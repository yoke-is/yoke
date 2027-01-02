//! The room relay as the host sees it: its host-only HTTP routes, and the
//! socket loop that keeps a room connected (reconnecting with backoff) and runs
//! the room's own polling while it is.

use crate::room::{Frame, Gathered, HostRoom, Member, Members, Room, Sous};
use std::cell::Cell;
use std::collections::VecDeque;
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, TryRecvError};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tungstenite::stream::MaybeTlsStream;
use tungstenite::Message;

/// Yoke's production relay, which also serves every invite link's join page.
pub const PRODUCTION_RELAY: &str = "https://yoke.is";
/// Yoke's staging relay. Rooms made on it stay on it, whatever the default later becomes.
pub const STAGING_RELAY: &str = "https://relay-staging.yoke.is";
/// Where new rooms, sign-in, credits and the account go; `YOKE_RELAY` overrides. A room made
/// earlier on staging stays there until the host moves it (`Rooms::move_room`). Release builds
/// sign in with the live Clerk instance that production serves (the `YOKE_CLERK_*` repository
/// variables).
pub const DEFAULT_RELAY: &str = PRODUCTION_RELAY;
const TICK: Duration = Duration::from_secs(4);
/// The most one round may spend making oversize images smaller for the room.
const SHRINK_FOR: Duration = Duration::from_secs(2);
const SNAPSHOT_EVERY: Duration = Duration::from_secs(20);
/// Unchanged snapshots go again this often (and on each connection), well
/// inside the relay's backlog, so a guest back from days away isn't left stale.
const RESNAPSHOT_EVERY: Duration = Duration::from_secs(60 * 60);
const BACKOFF_MAX: Duration = Duration::from_secs(60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
pub(crate) const READ_EVERY: Duration = Duration::from_millis(250);
const PING_EVERY: Duration = Duration::from_secs(20);
/// How often the host tells guests it is here while someone may be connected: with one lost,
/// the gap still stays inside the guest's "host gone" window (`crate::guest::HOST_GONE_AFTER`).
const PRESENCE_EVERY: Duration = Duration::from_secs(15);
/// The soonest a guest's word that it came (`crate::room::GUEST_HERE`) draws another heartbeat.
const PRESENCE_ANSWER_GAP: Duration = Duration::from_secs(1);
/// How often the host's app reads the requests to join, while the room is connected.
const JOIN_REQUESTS_EVERY: Duration = Duration::from_secs(60);
/// How often a room's key change that stopped is tried again while its socket stays up.
const KEY_CHANGE_EVERY: Duration = Duration::from_secs(60);
/// The longest one read of the requests to join may hold up the room's connection.
const JOIN_REQUESTS_WAIT: Duration = Duration::from_secs(5);
/// No frame and no pong for this long: the connection is taken as dead.
const DEAD_AFTER: Duration = Duration::from_secs(60);

pub fn base() -> String {
    std::env::var("YOKE_RELAY").unwrap_or_else(|_| DEFAULT_RELAY.into())
}

/// Yoke's own relays: production and staging.
pub(crate) const KNOWN_RELAYS: [&str; 2] = [PRODUCTION_RELAY, STAGING_RELAY];

/// Whether `relay` may be sent a Clerk access token: one of Yoke's own, or the
/// one this app is configured with (`base`).
pub fn trusted(relay: &str, base: &str) -> bool {
    let norm = |s: &str| s.trim_end_matches('/').to_ascii_lowercase();
    let relay = norm(relay);
    relay == norm(base) || KNOWN_RELAYS.contains(&relay.as_str())
}

/// Room protocol versions this app speaks; the relay names its own in `GET /api/health`.
/// 2 is Clerk sign-in on every route; 1 (a host token) is what Yoke 0.1.7 and earlier speak.
const PROTOCOLS: &[u64] = &[2];
const HEALTH_TIMEOUT: Duration = Duration::from_secs(5);

/// Whether the relay can serve this app's rooms, so room controls show only when they can work:
/// `GET {base}/api/health` must answer 200 with `{"service": "yoke-relay", "protocol": N}` for a
/// protocol in `PROTOCOLS`. Any other status, body or transport failure means unavailable.
pub fn answers(base: &str) -> bool {
    healthy(base, HEALTH_TIMEOUT)
}

fn healthy(base: &str, timeout: Duration) -> bool {
    // No redirects: the configured relay itself must answer.
    let probe = ureq::AgentBuilder::new()
        .timeout(timeout)
        .redirects(0)
        .build();
    let Ok(r) = probe
        .get(&format!("{}/api/health", base.trim_end_matches('/')))
        .call()
    else {
        return false;
    };
    if r.status() != 200 {
        return false;
    }
    let body = std::io::Read::take(r.into_reader(), 64 * 1024);
    let Ok(v) = serde_json::from_reader::<_, serde_json::Value>(body) else {
        return false;
    };
    v["service"] == "yoke-relay"
        && v["protocol"]
            .as_u64()
            .is_some_and(|p| PROTOCOLS.contains(&p))
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(15))
        .build()
}

/// A 404 the relay itself answered with one of `codes` (not a proxy's or a
/// wrong path's): the thing asked about is gone.
fn gone(r: Result<ureq::Response, ureq::Error>, codes: &[&str]) -> Result<bool, String> {
    match r {
        Ok(_) => Ok(false),
        Err(ureq::Error::Status(404, resp)) => {
            let code = resp
                .into_json::<serde_json::Value>()
                .ok()
                .and_then(|v| v["error"].as_str().map(str::to_string))
                .unwrap_or_default();
            if codes.contains(&code.as_str()) {
                Ok(true)
            } else {
                eprintln!("yoke: the relay answered 404 {code}");
                Err(SHARING_FAILED.into())
            }
        }
        Err(e) => Err(identity(e)),
    }
}

/// A Remove's answer: whether the relay recorded the removal. When the person had already left,
/// it says so with `removed`, which a relay from before that fix never sent. A room the relay
/// no longer has holds no one to keep out.
fn recorded(r: Result<ureq::Response, ureq::Error>) -> Result<bool, String> {
    let resp = match r {
        Err(ureq::Error::Status(404, resp)) => resp,
        r => return r.map(|_| true).map_err(identity),
    };
    let said: serde_json::Value = resp.into_json().unwrap_or_default();
    match said["error"].as_str() {
        Some("no_member") => Ok(said["removed"] == true),
        Some("no_room") => Ok(true),
        code => {
            eprintln!("yoke: the relay answered 404 {}", code.unwrap_or_default());
            Err(SHARING_FAILED.into())
        }
    }
}

/// Any other failure, in words; what the relay or the network said goes to the log.
fn why(e: ureq::Error) -> String {
    match e {
        ureq::Error::Status(code, r) => {
            eprintln!("yoke: the relay answered {code} {}", r.status_text());
            SHARING_FAILED.into()
        }
        ureq::Error::Transport(t) => {
            eprintln!("yoke: couldn't reach the relay ({t})");
            UNREACHABLE.into()
        }
    }
}

/// The relay couldn't be reached at all.
pub const UNREACHABLE: &str =
    "Yoke can't reach the sharing service. Check your connection, then try again.";

/// What a sharing request the relay refused or failed says, when nothing more specific is true.
pub const SHARING_FAILED: &str =
    "Sharing didn't work just now. Try again; if it keeps failing, use Report a problem.";

/// Where a Clerk access token comes from: the signed-in session, or a stand-in in tests. It is
/// called with the server the token is for, so it can refuse one its sign-in isn't.
pub type Token = std::sync::Arc<dyn Fn(&str) -> Result<String, String> + Send + Sync>;

/// The signed-in person's token: each time it is asked for, refused unless this sign-in is the
/// server's it is asked for.
pub fn clerk_token() -> Token {
    std::sync::Arc::new(|server| crate::auth::access_token_for(server).map_err(|e| e.to_string()))
}

/// What a token that couldn't be had says to the person: one refused because the sign-in isn't
/// the server's says so, naming it; any other failure reads as `or`.
pub fn token_refusal(e: String, or: &str) -> String {
    if e.starts_with(crate::auth::NOT_COVERED) {
        e
    } else {
        or.to_string()
    }
}

/// The Authorization header for a request to `server`.
fn bearer(token: &Token, server: &str) -> Result<String, String> {
    Ok(format!("Bearer {}", token(server)?))
}

/// Shared with UI error classification so only rejected sharing requests offer Retry.
pub const SHARING_THROTTLED: &str = "Sharing is busy right now. Wait a minute, then try again.";

/// The relay refused the access token; the window asks the person to sign in again.
pub const SIGN_IN_REFUSED: &str =
    "Yoke's server didn't accept your sign-in. Sign out and log in again.";

/// Deleting the room would erase the only live copy of its project, so the relay refused.
pub const KEPT_ON_SERVER: &str =
    "This project is kept on Yoke's server, so sharing can't be stopped here. Open it at app.yoke.is to choose who is in it.";

/// Known sign-in, permission and temporary sharing problems; other errors as `why`.
fn identity(e: ureq::Error) -> String {
    match e {
        ureq::Error::Status(401, _) => SIGN_IN_REFUSED.into(),
        ureq::Error::Status(403, r) => {
            let body = r.into_json::<serde_json::Value>().unwrap_or_default();
            match body["error"].as_str() {
                Some("not_member") => NOT_MEMBER.into(),
                Some("host_only") => HOST_ONLY.into(),
                Some("org_refused") => "Yoke couldn't set up sharing for your account. Use Report a problem so we can fix it.".into(),
                // The relay words this one, so its limit and advice stay in step with what it enforces.
                Some("room_quota") => match body["message"].as_str().map(str::trim) {
                    Some(m) if !m.is_empty() && m.len() <= 300 => m.into(),
                    _ => ROOM_QUOTA.into(),
                },
                other => {
                    eprintln!("yoke: the relay refused this ({})", other.unwrap_or("403"));
                    SHARING_FAILED.into()
                }
            }
        }
        ureq::Error::Status(409, r) => {
            let body = r.into_json::<serde_json::Value>().unwrap_or_default();
            match body["error"].as_str() {
                Some("tasks_on_server") => KEPT_ON_SERVER.into(),
                other => {
                    eprintln!("yoke: the relay refused this ({})", other.unwrap_or("409"));
                    SHARING_FAILED.into()
                }
            }
        }
        ureq::Error::Status(429, _) => SHARING_THROTTLED.into(),
        ureq::Error::Status(503, r) if r.header("x-yoke-error") == Some("room_unavailable") => {
            ROOM_UNAVAILABLE.into()
        }
        ureq::Error::Status(503, _) => SIGN_IN_SERVICE_DOWN.into(),
        e => why(e),
    }
}

/// The relay's 403 `host_only`.
const HOST_ONLY: &str = "Only the person who shared this project can do that.";

/// The relay couldn't ask Clerk about the access token.
const SIGN_IN_SERVICE_DOWN: &str =
    "Yoke's sign-in service can't be reached right now. Try again in a minute.";

/// Clerk couldn't renew the sign-in, so nothing was sent to the relay.
pub const SIGN_IN_UNREACHABLE: &str =
    "Yoke can't reach its sign-in service. Check your connection, then try again.";

/// The saved sign-in couldn't be used, so nothing was sent to the relay.
pub const SIGN_IN_UNUSABLE: &str =
    "Yoke couldn't use your saved sign-in. Try again; if it keeps failing, use Report a problem.";

/// What a failure to list or delete the host's rooms means, for the window to go by.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
#[serde(into = "&'static str")]
pub enum RoomErrorKind {
    /// No saved sign-in; nothing was sent.
    SignedOut,
    /// The sign-in couldn't be renewed just now; nothing was sent.
    SignInUnreachable,
    /// Refused, by the relay or before it was asked: nothing was done.
    Refused,
    /// Stop sharing a moved project: its old room may not be deleted, and the new one is untouched.
    OldRoomKept,
    /// No clear answer, which may come within seconds. The relay may have acted.
    Passing,
    /// No clear answer. The relay may have acted.
    Unclear,
}

/// The name the window knows it by.
impl From<RoomErrorKind> for &'static str {
    fn from(kind: RoomErrorKind) -> &'static str {
        match kind {
            RoomErrorKind::SignedOut => "signed_out",
            RoomErrorKind::SignInUnreachable => "sign_in_unreachable",
            RoomErrorKind::Refused => "refused",
            RoomErrorKind::OldRoomKept => "old_room_kept",
            RoomErrorKind::Passing => "passing",
            RoomErrorKind::Unclear => "unclear",
        }
    }
}

/// Why the host's rooms couldn't be listed, or one couldn't be deleted, in words fit to show.
#[derive(Clone, Debug, PartialEq)]
pub struct RoomError {
    pub kind: RoomErrorKind,
    pub message: String,
}

impl RoomError {
    pub fn new(kind: RoomErrorKind, message: impl Into<String>) -> RoomError {
        RoomError {
            kind,
            message: message.into(),
        }
    }

    pub fn refused(message: impl Into<String>) -> RoomError {
        RoomError::new(RoomErrorKind::Refused, message)
    }

    /// Getting the access token failed.
    fn before_sending(why: String) -> RoomError {
        if why == crate::auth::SIGNED_OUT {
            return RoomError::new(RoomErrorKind::SignedOut, why);
        }
        eprintln!("yoke: no sign-in for the relay: {why}");
        if why.starts_with(crate::auth::NOT_COVERED) {
            return RoomError::refused(why);
        }
        if crate::auth::clerk_down(&why) {
            RoomError::new(RoomErrorKind::SignInUnreachable, SIGN_IN_UNREACHABLE)
        } else {
            RoomError::refused(SIGN_IN_UNUSABLE)
        }
    }

    /// The request was sent and failed, as `identity` says.
    fn answered(message: String) -> RoomError {
        let kind = match message.as_str() {
            SIGN_IN_REFUSED | HOST_ONLY | NOT_MEMBER | SHARING_THROTTLED | KEPT_ON_SERVER => {
                RoomErrorKind::Refused
            }
            UNREACHABLE | SHARING_FAILED | SIGN_IN_SERVICE_DOWN => RoomErrorKind::Passing,
            _ => RoomErrorKind::Unclear,
        };
        RoomError { kind, message }
    }
}

impl std::fmt::Display for RoomError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl From<RoomError> for String {
    fn from(e: RoomError) -> String {
        e.message
    }
}

/// The relay answered, but the project's room on it failed (`room_unavailable`): not a sign-in problem.
pub const ROOM_UNAVAILABLE: &str =
    "Yoke's server can't reach this project right now. Try again in a minute.";

/// Shown when the relay refuses a new room for the quota without saying why.
pub const ROOM_QUOTA: &str =
    "You've reached the most shared projects you can have. Stop sharing one you no longer use to share another.";

/// A room the signed-in person created on the relay and hasn't deleted.
#[derive(Clone, Debug, PartialEq, serde::Deserialize, serde::Serialize)]
pub struct OwnedRoom {
    pub room: String,
    pub org: String,
    pub kind: String,
    /// Milliseconds since the epoch.
    pub created: u64,
    /// Its project is kept on the server, so [`delete_room`] is refused.
    #[serde(default)]
    pub on_server: bool,
    /// The project's name, for one kept on the server.
    #[serde(default)]
    pub name: Option<String>,
}

/// The rooms the signed-in person created, oldest first, and how many project rooms they may own.
#[derive(Debug, serde::Deserialize)]
pub struct OwnedRooms {
    pub rooms: Vec<OwnedRoom>,
    pub quota: u32,
}

pub fn owned_rooms(base: &str, token: &Token) -> Result<OwnedRooms, RoomError> {
    agent()
        .get(&format!("{base}/api/rooms"))
        .set(
            "Authorization",
            &bearer(token, base).map_err(RoomError::before_sending)?,
        )
        .call()
        .map_err(|e| RoomError::answered(identity(e)))?
        .into_json()
        .map_err(|e| {
            eprintln!("yoke: the relay's list of rooms couldn't be read ({e})");
            RoomError::answered(SHARING_FAILED.into())
        })
}

/// Delete one of the signed-in person's rooms for good: every socket in it closes with
/// [`CLOSE_DELETED`] and its links stop working. One already gone is fine.
pub fn delete_room(base: &str, token: &Token, room: &str) -> Result<(), RoomError> {
    if room.len() != 32 || !room.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(RoomError::refused("that isn't a shared project's id"));
    }
    gone(
        agent()
            .delete(&format!("{base}/api/rooms/{room}"))
            .set(
                "Authorization",
                &bearer(token, base).map_err(RoomError::before_sending)?,
            )
            .call(),
        &["no_room"],
    )
    .map(drop)
    .map_err(RoomError::answered)
}

#[derive(Debug, PartialEq)]
pub enum LeaveRoom {
    Left,
    JoinedAgain(Option<String>),
}

/// Tell a room the signed-in guest left it, so a host who hadn't admitted them yet stops
/// waiting on them. A member already admitted stays until the host removes them, unless the
/// project is on the server: there it takes them out.
pub fn leave_room(
    base: &str,
    token: &Token,
    room: &str,
    membership: Option<&str>,
) -> Result<LeaveRoom, String> {
    let bearer = bearer(token, base)?;
    let sent = agent()
        .post(&format!("{base}/api/rooms/{room}/leave"))
        .set("Authorization", &bearer)
        .send_json(membership.map_or_else(
            || serde_json::json!({}),
            |id| serde_json::json!({"membership": id}),
        ));
    match sent {
        Ok(_) => Ok(LeaveRoom::Left),
        Err(ureq::Error::Status(409, response)) => {
            let said: serde_json::Value = response
                .into_json()
                .map_err(|_| SHARING_FAILED.to_string())?;
            if said["error"] != "joined_again" {
                return Err(SHARING_FAILED.into());
            }
            let current = match said.get("membership") {
                Some(serde_json::Value::String(id)) => Some(id.clone()),
                Some(serde_json::Value::Null) => None,
                // The first membership-aware relay returned only the refusal. An admitted
                // member can recover its own current id from the project API on that relay.
                _ => agent()
                    .get(&format!("{base}/api/projects/{room}/members"))
                    .set("Authorization", &bearer)
                    .call()
                    .ok()
                    .and_then(|r| r.into_json::<serde_json::Value>().ok())
                    .and_then(|v| v["membership"].as_str().map(str::to_owned)),
            };
            Ok(LeaveRoom::JoinedAgain(current))
        }
        Err(error) => Err(why(error)),
    }
}

/// Tell a room the signed-in person just changed their name or photo, so it asks Clerk at once
/// and its host hears of it before anything they send after this answers.
pub fn profile_changed(base: &str, token: &Token, room: &str) -> Result<(), String> {
    agent()
        .post(&format!("{base}/api/rooms/{room}/profile-changed"))
        // The save it follows has already worked: a slow room keeps it waiting no longer.
        .timeout(Duration::from_secs(5))
        .set("Authorization", &bearer(token, base)?)
        .call()
        .map(drop)
        .map_err(why)
}

/// The close code of every socket in a room its host deleted: final, never reconnected.
pub const CLOSE_DELETED: u16 = 4005;

/// A new room on the relay for the Clerk organization `org`: its id. The caller becomes its host.
pub fn create(base: &str, token: &Token, org: &str) -> Result<String, String> {
    #[derive(serde::Deserialize)]
    struct Made {
        room: String,
    }
    let made: Made = agent()
        .post(&format!("{base}/api/rooms"))
        .set("Authorization", &bearer(token, base)?)
        .send_json(serde_json::json!({ "org": org }))
        .map_err(identity)?
        .into_json()
        .map_err(|e| e.to_string())?;
    Ok(made.room)
}

/// The relay's 403 `not_member`, in words: the signed-in account isn't the owner the relay has
/// for this project's sharing (a room made under the old team rules, or another sign-in).
pub const NOT_MEMBER: &str =
    "Sharing for this project doesn't recognize your signed-in account. Log in as whoever shared it; if that's you, use Report a problem.";

/// The organization the signed-in person owns, which the relay makes (with them as its admin)
/// when they own none.
pub fn own_org(base: &str, token: &Token) -> Result<String, String> {
    const OUTDATED: &str = "The sharing service needs updating before this project can be shared.";
    let got: serde_json::Value = match agent()
        .post(&format!("{base}/api/orgs/own"))
        .set("Authorization", &bearer(token, base)?)
        .send_json(serde_json::json!({}))
    {
        // A relay from before this route.
        Err(ureq::Error::Status(404 | 405, _)) => return Err(OUTDATED.into()),
        r => r
            .map_err(identity)?
            .into_json()
            .map_err(|e| e.to_string())?,
    };
    match got["org"].as_str() {
        Some(o) if o.starts_with("org_") => Ok(o.to_string()),
        _ => Err(OUTDATED.into()),
    }
}

/// A project room under `org` when the person is still in it, else under an organization of their
/// own, so sharing never stops at someone else's team. Yields the room and the org it is under.
pub fn share_project(
    base: &str,
    token: &Token,
    org: Option<&str>,
) -> Result<(String, String), String> {
    if let Some(o) = org.filter(|o| !o.is_empty()) {
        match create_project(base, token, o) {
            Ok(room) => return Ok((room, o.to_string())),
            Err(e) if e == NOT_MEMBER => {}
            Err(e) => return Err(e),
        }
    }
    let own = own_org(base, token)?;
    Ok((create_project(base, token, &own)?, own))
}

/// A project room keeps its owner's organization and admits guests only to that room. A room
/// the relay made without that access is deleted again, so it doesn't hold a quota slot.
pub fn create_project(base: &str, token: &Token, org: &str) -> Result<String, String> {
    const OUTDATED: &str = "The sharing service needs updating before this project can be shared.";
    let made: serde_json::Value = agent()
        .post(&format!("{base}/api/rooms"))
        .set("Authorization", &bearer(token, base)?)
        .send_json(serde_json::json!({ "org": org, "guest_scope": "project" }))
        .map_err(identity)?
        .into_json()
        .map_err(|_| OUTDATED.to_string())?;
    let room = made["room"].as_str().ok_or(OUTDATED)?;
    let refused = match (made["org"].as_str(), made["guest_scope"].as_str()) {
        (Some(o), Some("project")) if o == org => return Ok(room.to_string()),
        (_, None) => OUTDATED,
        _ => "The sharing service returned different project access.",
    };
    if let Err(e) = delete_room(base, token, room) {
        eprintln!("yoke: a room made without project access could not be deleted: {e}");
    }
    Err(refused.into())
}

/// The relay's answer to an invite for `role`. A relay from before roles answers with no role and
/// makes every invite Collaborator, so any other role it didn't confirm is refused.
fn invite_answer(
    r: &serde_json::Value,
    role: crate::room::RoomRole,
) -> Result<(String, String), String> {
    match r.get("role") {
        None if role != crate::room::RoomRole::Collaborator => {
            return Err(format!(
                "Sharing can't make {} invites yet. Try Collaborator.",
                role.label()
            ))
        }
        Some(v) if v.as_str().and_then(crate::room::RoomRole::parse) != Some(role) => {
            return Err("Sharing made a different invite than asked. Try again.".into())
        }
        _ => {}
    }
    match (r["id"].as_str(), r["secret"].as_str()) {
        (Some(id), Some(secret)) => Ok((id.into(), secret.into())),
        _ => Err("Yoke's server sent no invite".into()),
    }
}

/// Whether the relay may be handed `link` to email: a key-less invite's, with no field but those
/// `relay/src/inviteEmail.ts` takes. Above all not the room key (`k=`).
fn emailable(link: &str) -> bool {
    link.split_once('#').is_some_and(|(_, fields)| {
        fields.split('&').all(|f| {
            matches!(
                f.split_once('='),
                Some(("i" | "relay" | "w" | "b" | "c" | "r" | "n", _))
            )
        })
    })
}

/// The host-only routes of one room, signed with the host's Clerk access token.
#[derive(Clone)]
pub struct Api {
    url: String,
    /// The server `url` is on: the one the token is asked for.
    relay: String,
    token: Token,
    /// For the reads the room's connection loop makes (requests to join, the project's name):
    /// kept, so each read after the first goes over the connection the last one left open instead
    /// of paying for a new handshake inside its short wait. Replaced each time the room's socket
    /// connects again, since a network change can have dropped the kept connection without a word.
    brief: std::sync::Arc<Mutex<ureq::Agent>>,
}

fn brief_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(JOIN_REQUESTS_WAIT)
        .build()
}

const MAX_ITEM_SHARE_REPLY: u64 = 256 * 1024;
pub(crate) const ITEM_SHARE_STOPPED: &str = "Everything is stopped. Resume to share an item.";

pub(crate) enum ItemShareCreated {
    Created,
    IdUsed,
}

fn item_share_error(error: ureq::Error) -> String {
    match error {
        ureq::Error::Status(404 | 405, _) => {
            "This shared item is unavailable. Make a new link if the sharing service supports it."
                .into()
        }
        ureq::Error::Status(413, _) => "This item is too large to share as a link.".into(),
        error => identity(error),
    }
}

impl Api {
    pub fn new(room: &Room) -> Api {
        Api::with_token(room, clerk_token())
    }

    pub fn with_token(room: &Room, token: Token) -> Api {
        Api::at(&room.relay, &room.room, token)
    }

    /// The routes of room `room` on `relay`.
    pub fn at(relay: &str, room: &str, token: Token) -> Api {
        Api {
            url: format!("{}/api/rooms/{room}", relay.trim_end_matches('/')),
            relay: relay.trim_end_matches('/').to_string(),
            token,
            brief: std::sync::Arc::new(Mutex::new(brief_agent())),
        }
    }

    fn brief(&self) -> ureq::Agent {
        self.brief.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// The next read opens a new connection.
    fn fresh_brief(&self) {
        *self.brief.lock().unwrap_or_else(|e| e.into_inner()) = brief_agent();
    }

    /// The same routes for `room`, reading through `self`'s connection to the relay.
    pub fn alongside(&self, room: &Room, token: Token) -> Api {
        Api {
            brief: std::sync::Arc::clone(&self.brief),
            ..Api::with_token(room, token)
        }
    }

    fn auth(&self) -> Result<String, String> {
        bearer(&self.token, &self.relay)
    }

    /// A single-use invite for someone who will join as `role`: its id, and its secret for the link's fragment.
    pub fn invite(&self, role: crate::room::RoomRole) -> Result<(String, String), String> {
        self.new_invite(role).map(|(id, secret, _)| (id, secret))
    }

    /// `invite`, and whether the relay says it can email this one's link.
    pub fn new_invite(
        &self,
        role: crate::room::RoomRole,
    ) -> Result<(String, String, bool), String> {
        let r: serde_json::Value = agent()
            .post(&format!("{}/invites", self.url))
            .set("Authorization", &self.auth()?)
            .send_json(serde_json::json!({ "role": role }))
            .map_err(identity)?
            .into_json()
            .map_err(|e| e.to_string())?;
        let (id, secret) = invite_answer(&r, role).inspect_err(|_| {
            // The relay made an invite nobody will hold the link to: withdraw it, best effort.
            if let Some(id) = r["id"].as_str() {
                let _ = self.drop_invite(id);
            }
        })?;
        Ok((id, secret, r["email"] == true))
    }

    /// Ask the relay to email `link` to `to`, naming `project`. True once the relay has sent it.
    /// False when it couldn't (the email service failing, a send limit, or no sign-in), or when
    /// `link` isn't one the relay may see: then nothing goes to it.
    pub fn email_invite(&self, to: &str, link: &str, project: &str) -> bool {
        let (true, Ok(auth)) = (emailable(link), self.auth()) else {
            return false;
        };
        agent()
            .post(&format!("{}/invite-email", self.url))
            .set("Authorization", &auth)
            .send_json(serde_json::json!({ "to": to, "link": link, "project": project }))
            .ok()
            .and_then(|r| r.into_json::<serde_json::Value>().ok())
            .is_some_and(|v| v["sent"] == true)
    }

    /// Withdraw an invite; one already gone is fine.
    /// True when the relay says the invite (or its room) was already gone.
    pub fn drop_invite(&self, id: &str) -> Result<bool, String> {
        gone(
            agent()
                .delete(&format!("{}/invites/{id}", self.url))
                .set("Authorization", &self.auth()?)
                .call(),
            &["no_invite", "no_room"],
        )
    }

    pub(crate) fn is_for_item_room(&self, room: &Room) -> bool {
        self.url == format!("{}/api/rooms/{}", room.relay, room.room)
    }

    fn item_request(
        &self,
        method: &str,
        id: &str,
        may_send: &dyn Fn() -> bool,
    ) -> Result<ureq::Request, String> {
        self.item_request_at(method, id, "", may_send)
    }

    fn item_request_at(
        &self,
        method: &str,
        id: &str,
        sub: &str,
        may_send: &dyn Fn() -> bool,
    ) -> Result<ureq::Request, String> {
        self.link_request(method, "shares", id, sub, Duration::from_secs(15), may_send)
    }

    /// `method` on the secret link `id` of `kind` (`shares` or `videos`) in this room, signed as
    /// the host.
    fn link_request(
        &self,
        method: &str,
        kind: &str,
        id: &str,
        sub: &str,
        timeout: Duration,
        may_send: &dyn Fn() -> bool,
    ) -> Result<ureq::Request, String> {
        if id.len() != 32
            || !id
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        {
            return Err("That isn't a shared-item link id.".into());
        }
        if !may_send() {
            return Err(ITEM_SHARE_STOPPED.into());
        }
        let auth = self.auth()?;
        // Getting the access token can refresh it over the network.
        if !may_send() {
            return Err(ITEM_SHARE_STOPPED.into());
        }
        let (base, room) = self.url.rsplit_once("/api/rooms/").ok_or(SHARING_FAILED)?;
        let url = format!(
            "{}/api/rooms/{room}/{kind}/{id}{sub}",
            base.trim_end_matches('/')
        );
        Ok(ureq::AgentBuilder::new()
            .timeout(timeout)
            .redirects(0)
            .build()
            .request(method, &url)
            .set("Authorization", &auth))
    }

    pub(crate) fn create_item_share(
        &self,
        id: &str,
        visibility: crate::item_shares::Visibility,
        sealed: &str,
        level: crate::redact::Level,
        preview: Option<&crate::item_share_preview::Preview>,
        may_send: &dyn Fn() -> bool,
    ) -> Result<ItemShareCreated, String> {
        // Beside the sealed bytes, how much was hidden from them: the relay shows nothing to
        // anyone with the link unless something was.
        let mut body = serde_json::json!({
            "visibility": visibility,
            "sealed": sealed,
            "level": level.as_str(),
        });
        if let Some(preview) = preview {
            // The one part of a link the relay can read: its card's name and excerpt.
            body["preview"] = serde_json::json!(preview);
        }
        match self.item_request("POST", id, may_send)?.send_json(body) {
            Ok(response) if response.status() == 201 => Ok(ItemShareCreated::Created),
            Err(ureq::Error::Status(409, response)) => {
                let mut reader = response.into_reader();
                let code: serde_json::Value =
                    serde_json::from_reader(std::io::Read::take(&mut reader, 512))
                        .unwrap_or_default();
                if code["error"] == "share_id_used" {
                    Ok(ItemShareCreated::IdUsed)
                } else {
                    Err(SHARING_FAILED.into())
                }
            }
            Ok(_) => Err(SHARING_FAILED.into()),
            Err(error) => Err(item_share_error(error)),
        }
    }

    pub(crate) fn read_item_share(
        &self,
        id: &str,
        may_send: &dyn Fn() -> bool,
    ) -> Result<Option<String>, String> {
        match self.item_request("GET", id, may_send)?.call() {
            Ok(response) if response.status() == 200 => {
                #[derive(serde::Deserialize)]
                struct Item {
                    sealed: String,
                }
                let item = serde_json::from_reader::<_, Item>(std::io::Read::take(
                    response.into_reader(),
                    MAX_ITEM_SHARE_REPLY,
                ))
                .map_err(|_| SHARING_FAILED.to_string())?;
                Ok(Some(item.sealed))
            }
            Err(ureq::Error::Status(404, _)) => Ok(None),
            Ok(_) => Err(SHARING_FAILED.into()),
            Err(error) => Err(item_share_error(error)),
        }
    }

    fn change_item_share(
        &self,
        method: &str,
        id: &str,
        body: Option<serde_json::Value>,
        may_send: &dyn Fn() -> bool,
    ) -> Result<(), String> {
        let request = self.item_request(method, id, may_send)?;
        let response = match body {
            Some(body) => request.send_json(body),
            None => request.call(),
        }
        .map_err(item_share_error)?;
        if response.status() == 204 {
            Ok(())
        } else {
            Err(SHARING_FAILED.into())
        }
    }

    pub(crate) fn replace_item_share(
        &self,
        id: &str,
        sealed: &str,
        level: crate::redact::Level,
        may_send: &dyn Fn() -> bool,
    ) -> Result<(), String> {
        self.change_item_share(
            "PUT",
            id,
            Some(serde_json::json!({ "sealed": sealed, "level": level.as_str() })),
            may_send,
        )
    }

    pub(crate) fn set_item_share_visibility(
        &self,
        id: &str,
        visibility: crate::item_shares::Visibility,
        may_send: &dyn Fn() -> bool,
    ) -> Result<(), String> {
        self.change_item_share(
            "PATCH",
            id,
            Some(serde_json::json!({ "visibility": visibility })),
            may_send,
        )
    }

    /// Sends a link's full copy for members.
    pub(crate) fn put_item_share_full(
        &self,
        id: &str,
        sealed: &str,
        half: &str,
        may_send: &dyn Fn() -> bool,
    ) -> Result<(), String> {
        let body = serde_json::json!({ "sealed": sealed, "half": half });
        match self
            .item_request_at("PUT", id, "/full", may_send)?
            .send_json(body)
        {
            Ok(response) if response.status() == 204 => Ok(()),
            // An older relay has no such path, a link no longer for anyone with Hide on takes no
            // full copy, and one whose half the relay holds differs from this Mac's keeps none:
            // either way members read the hidden one, and sending again changes nothing.
            Err(ureq::Error::Status(404 | 405 | 409, _)) => Ok(()),
            Ok(_) => Err(SHARING_FAILED.into()),
            Err(error) => Err(item_share_error(error)),
        }
    }

    pub(crate) fn revoke_item_share(&self, id: &str) -> Result<(), String> {
        self.change_item_share("DELETE", id, None, &|| true)
    }

    /// Revoke a removed project's link. A room the relay no longer has holds no link either. Only
    /// the relay's own answer counts: a proxy's 404 page says nothing about the link.
    pub(crate) fn forget_item_share(&self, id: &str) -> Result<(), String> {
        match self.item_request("DELETE", id, &|| true)?.call() {
            Ok(response) if response.status() == 204 => Ok(()),
            Err(ureq::Error::Status(404, r)) => match r.into_json::<serde_json::Value>() {
                Ok(v) if matches!(v["error"].as_str(), Some("not_found" | "no_room")) => Ok(()),
                _ => Err(SHARING_FAILED.into()),
            },
            Ok(_) => Err(SHARING_FAILED.into()),
            Err(error) => Err(item_share_error(error)),
        }
    }
}

/// Why the relay didn't do what a video link asked.
#[derive(Debug, PartialEq)]
pub(crate) enum VideoError {
    /// The relay has no such link: it ended, or its room did.
    Gone,
    /// The id was used before, perhaps by this same create whose answer was lost.
    Used,
    /// The relay keeps no videos yet.
    Unavailable,
    /// Asking again changes nothing.
    Refused(String),
    /// Worth trying again.
    Later(String),
}

const VIDEO_CALL_TIME: Duration = Duration::from_secs(15);
/// One sealed chunk is 1 MiB: enough for a slow uplink. A stop ends it sooner.
const VIDEO_CHUNK_TIME: Duration = Duration::from_secs(120);

fn video_error(error: ureq::Error) -> VideoError {
    let (status, response) = match error {
        ureq::Error::Status(status, response) => (status, response),
        error => return VideoError::Later(why(error)),
    };
    let mut body = std::io::Read::take(response.into_reader(), 4096);
    let answer: serde_json::Value = serde_json::from_reader(&mut body).unwrap_or_default();
    let code = answer["error"].as_str().unwrap_or_default();
    match (status, code) {
        (404, "not_found" | "no_room") => VideoError::Gone,
        (409, "share_id_used") => VideoError::Used,
        (503, "videos_unavailable") => VideoError::Unavailable,
        (403, "video_quota") => VideoError::Refused(
            "Your shared videos already take up all the space they can (5 GB, or 500 videos). Revoke one you no longer need, then share this one."
                .into(),
        ),
        (413, _) => VideoError::Refused(VIDEO_TOO_LARGE.into()),
        (429, "video_day_limit") => VideoError::Later(
            "Today's limit for shared videos is used up. Yoke goes on when it resets.".into(),
        ),
        (429, _) => VideoError::Later(SHARING_THROTTLED.into()),
        (401, _) => VideoError::Later(SIGN_IN_REFUSED.into()),
        // Only the relay's own answer is final: a network's block page has no code, and another
        // account's refusal ends with the right sign-in.
        (400, code) if code.starts_with("bad_") => {
            eprintln!("yoke: the relay refused a video link ({status} {code})");
            VideoError::Refused(SHARING_FAILED.into())
        }
        _ => {
            eprintln!("yoke: the relay answered a video link {status} {code}");
            VideoError::Later(SHARING_FAILED.into())
        }
    }
}

pub(crate) const VIDEO_TOO_LARGE: &str =
    "This video is over 250 MB, too large to share as a link. Record a shorter one or a smaller area.";

/// The relay's own success. Anything else that isn't an error (a sign-in page a network puts in the
/// way, a redirect) did nothing there.
fn video_done(
    answer: Result<ureq::Response, ureq::Error>,
    status: u16,
) -> Result<ureq::Response, VideoError> {
    match answer {
        Ok(response) if response.status() == status => Ok(response),
        Ok(_) => Err(VideoError::Later(SHARING_FAILED.into())),
        Err(error) => Err(video_error(error)),
    }
}

/// A chunk's bytes, which stop coming once `may_send` says no, so a stop cuts the request short.
struct WhileAllowed<'a> {
    left: &'a [u8],
    may_send: &'a dyn Fn() -> bool,
}

impl std::io::Read for WhileAllowed<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if !(self.may_send)() {
            return Err(std::io::Error::other("stopped"));
        }
        let n = buf.len().min(self.left.len()).min(16 * 1024);
        buf[..n].copy_from_slice(&self.left[..n]);
        self.left = &self.left[n..];
        Ok(n)
    }
}

impl Api {
    fn video_request(
        &self,
        method: &str,
        id: &str,
        sub: &str,
        timeout: Duration,
        may_send: &dyn Fn() -> bool,
    ) -> Result<ureq::Request, VideoError> {
        self.link_request(method, "videos", id, sub, timeout, may_send)
            .map_err(VideoError::Later)
    }

    /// Make video link `id`, ready for its chunks. `sealed` describes the video, whose own size is
    /// `bytes`.
    pub(crate) fn create_video(
        &self,
        id: &str,
        visibility: crate::item_shares::Visibility,
        sealed: &str,
        bytes: u64,
        may_send: &dyn Fn() -> bool,
    ) -> Result<(), VideoError> {
        let body =
            serde_json::json!({ "visibility": visibility, "sealed": sealed, "bytes": bytes });
        let request = self.video_request("POST", id, "", VIDEO_CALL_TIME, may_send)?;
        video_done(request.send_json(body), 201).map(drop)
    }

    /// The chunks of video link `id` the relay still waits for; none once it can be opened.
    pub(crate) fn missing_video_chunks(
        &self,
        id: &str,
        may_send: &dyn Fn() -> bool,
    ) -> Result<Vec<usize>, VideoError> {
        #[derive(serde::Deserialize)]
        struct Upload {
            missing: Vec<usize>,
        }
        let request = self.video_request("GET", id, "/upload", VIDEO_CALL_TIME, may_send)?;
        video_done(request.call(), 200)?
            .into_json::<Upload>()
            .map(|upload| upload.missing)
            .map_err(|_| VideoError::Later(SHARING_FAILED.into()))
    }

    pub(crate) fn put_video_chunk(
        &self,
        id: &str,
        n: usize,
        sealed: &[u8],
        may_send: &dyn Fn() -> bool,
    ) -> Result<(), VideoError> {
        let answer = self
            .video_request(
                "PUT",
                id,
                &format!("/chunks/{n}"),
                VIDEO_CHUNK_TIME,
                may_send,
            )?
            .set("Content-Type", "application/octet-stream")
            .set("Content-Length", &sealed.len().to_string())
            .send(WhileAllowed {
                left: sealed,
                may_send,
            });
        video_done(answer, 204).map(drop)
    }

    pub(crate) fn set_video_visibility(
        &self,
        id: &str,
        visibility: crate::item_shares::Visibility,
        may_send: &dyn Fn() -> bool,
    ) -> Result<(), VideoError> {
        let request = self.video_request("PATCH", id, "", VIDEO_CALL_TIME, may_send)?;
        let body = serde_json::json!({ "visibility": visibility });
        video_done(request.send_json(body), 204).map(drop)
    }

    /// End video link `id`: nothing opens it from then on. One the relay no longer has is ended
    /// too. It only ends exposure, so it goes while everything is stopped.
    pub(crate) fn end_video(&self, id: &str) -> Result<(), VideoError> {
        let request = self.video_request("DELETE", id, "", VIDEO_CALL_TIME, &|| true)?;
        match video_done(request.call(), 204) {
            Ok(_) | Err(VideoError::Gone) => Ok(()),
            Err(error) => Err(error),
        }
    }
}

impl Api {
    /// `method` on stream `id` of this room, signed as the host. Whether it may go while
    /// everything is stopped is the caller's to decide: ending exposure always may.
    fn stream_request(&self, method: &str, id: &str) -> Result<ureq::Request, String> {
        if id.len() != 32
            || !id
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        {
            return Err("That isn't a live stream id.".into());
        }
        let auth = self.auth()?;
        Ok(ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(15))
            .redirects(0)
            .build()
            .request(method, &format!("{}/streams/{id}", self.url))
            .set("Authorization", &auth))
    }
}

/// What a person reads when the relay refuses a stream change, by the relay's code.
fn stream_error(error: ureq::Error) -> String {
    let ureq::Error::Status(status, response) = error else {
        return identity(error);
    };
    stream_refusal(status, stream_code(response).as_deref())
}

/// The relay's own code for a refusal. None when the answer isn't the relay's, as a proxy's page.
fn stream_code(response: ureq::Response) -> Option<String> {
    let said: serde_json::Value =
        serde_json::from_reader(std::io::Read::take(response.into_reader(), 512)).ok()?;
    Some(said["error"].as_str()?.to_string())
}

fn stream_refusal(status: u16, code: Option<&str>) -> String {
    match (status, code) {
        (_, Some("too_many_streams")) => {
            "This project already has 3 live streams. Stop one to start another.".into()
        }
        (_, Some("needs_hide")) => {
            "A live stream for anyone with the link must hide sensitive data.".into()
        }
        (_, Some("host_only")) => "Only the project's owner can manage its live streams.".into(),
        (_, Some("tasks_not_here")) => {
            "Only a project on its server can be live streamed. Move this project to the server first.".into()
        }
        (409, Some("late_change")) => {
            "A newer change to this live stream got there first. Try again.".into()
        }
        (404, Some("not_found")) => "That live stream has ended.".into(),
        (404 | 405, _) => {
            "Live streams aren't available on this project's server yet. Try again after it is updated.".into()
        }
        _ => "Yoke couldn't reach the live stream service.".into(),
    }
}

impl crate::streams::StreamApi for Api {
    fn create_stream(
        &self,
        id: &str,
        visibility: crate::item_shares::Visibility,
        hide: bool,
        token_hash: &str,
    ) -> Result<crate::streams::Created, crate::streams::CreateError> {
        use crate::streams::CreateError;
        let body =
            serde_json::json!({ "visibility": visibility, "hide": hide, "token_hash": token_hash });
        let request = self
            .stream_request("PUT", id)
            .map_err(CreateError::Refused)?;
        match request.send_json(body) {
            Ok(r) if r.status() == 200 || r.status() == 201 => r
                .into_json::<crate::streams::Created>()
                .map_err(|_| CreateError::Unsure(SHARING_FAILED.into())),
            // The server's own refusals: the stream was never made. A server error, a timeout a
            // proxy answers (408) or a rate limit may come after it was.
            Err(error @ ureq::Error::Status(400 | 401 | 403 | 404 | 405 | 409 | 413, _)) => {
                Err(CreateError::Refused(stream_error(error)))
            }
            // No answer, or one we can't read: it may have been made.
            Ok(_) => Err(CreateError::Unsure(SHARING_FAILED.into())),
            Err(error) => Err(CreateError::Unsure(stream_error(error))),
        }
    }

    fn set_stream_visibility(
        &self,
        id: &str,
        visibility: crate::item_shares::Visibility,
        undoes: Option<u64>,
    ) -> Result<crate::streams::Answer, String> {
        self.patch_stream(id, "visibility", serde_json::json!(visibility), undoes)
    }

    fn set_stream_paused(
        &self,
        id: &str,
        paused: bool,
        undoes: Option<u64>,
    ) -> Result<crate::streams::Answer, String> {
        let state = if paused { "paused" } else { "live" };
        self.patch_stream(id, "state", serde_json::json!(state), undoes)
    }

    fn end_stream(&self, id: &str) -> Result<(), String> {
        match self.stream_request("DELETE", id)?.call() {
            Ok(r) if r.status() == 204 => Ok(()),
            // Only the server's own answer counts: a proxy's 404 page says nothing about the stream.
            Err(ureq::Error::Status(404, r)) => match r.into_json::<serde_json::Value>() {
                Ok(v) if matches!(v["error"].as_str(), Some("not_found" | "no_room")) => Ok(()),
                _ => Err(SHARING_FAILED.into()),
            },
            Ok(_) => Err(SHARING_FAILED.into()),
            Err(error) => Err(stream_error(error)),
        }
    }

    fn sign_in(&self) -> Result<(), String> {
        self.auth().map(|_| ())
    }

    fn list_streams(&self) -> Result<Vec<crate::streams::Listed>, String> {
        #[derive(serde::Deserialize)]
        struct Streams {
            streams: Vec<crate::streams::Listed>,
        }
        let auth = self.auth()?;
        let read = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(15))
            .redirects(0)
            .build()
            .get(&format!("{}/streams", self.url))
            .set("Authorization", &auth)
            .call();
        match read {
            Ok(r) if r.status() == 200 => r
                .into_json::<Streams>()
                .map(|s| s.streams)
                .map_err(|_| SHARING_FAILED.into()),
            Ok(_) => Err(SHARING_FAILED.into()),
            Err(error) => Err(stream_error(error)),
        }
    }
}

impl Api {
    /// Change `field` of stream `id` to `value`, naming the pause or narrowing it undoes, if any.
    fn patch_stream(
        &self,
        id: &str,
        field: &str,
        value: serde_json::Value,
        undoes: Option<u64>,
    ) -> Result<crate::streams::Answer, String> {
        use crate::streams::Answer;
        let mut body = serde_json::json!({ field: value });
        if let Some(n) = undoes {
            body["undoes"] = n.into();
        }
        match self.stream_request("PATCH", id)?.send_json(body) {
            Ok(r) if r.status() == 200 => r
                .into_json::<serde_json::Value>()
                .ok()
                .and_then(|v| v["number"].as_u64())
                .map(Answer::Holds)
                .ok_or_else(|| SHARING_FAILED.into()),
            Ok(_) => Err(SHARING_FAILED.into()),
            Err(ureq::Error::Status(status, r)) => match (status, stream_code(r).as_deref()) {
                (409, Some("late_change")) => Ok(Answer::Late),
                // Only the server's own answer counts: a proxy's 404 page says nothing about the stream.
                (404, Some("not_found" | "no_room")) => Ok(Answer::Ended),
                (404, _) => Err(SHARING_FAILED.into()),
                (_, code) => Err(stream_refusal(status, code)),
            },
            Err(error) => Err(stream_error(error)),
        }
    }
}

/// A member id fit for a URL path: a Clerk user id, as the relay's member routes match it
/// (`user_` and word characters). Anything else could point the host's signed request elsewhere.
fn member_segment(id: &str) -> Result<&str, String> {
    let ok = id.strip_prefix("user_").is_some_and(|rest| {
        !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    });
    if ok {
        Ok(id)
    } else {
        Err(crate::room::NOT_IN_ROOM.into())
    }
}

/// What a relay from before reusable links says when asked for one or for the list.
const NO_LINKS: &str =
    "Sharing can't make secret links yet. Try again after the sharing service is updated.";

/// What a relay from before link lengths says when asked for a link that runs out.
const NO_LASTS: &str =
    "Sharing can't make links that run out yet. Choose Never, or try again after the sharing service is updated.";

/// The relay's answer to a reusable link for `role` asked to last `lasts`: its id, secret,
/// creation time and expiry. A relay from before reusable links answers with a single-use invite
/// instead, and one from before link lengths with a link that never runs out: both are refused.
fn link_answer(
    r: &serde_json::Value,
    role: crate::room::RoomRole,
    lasts: Option<u64>,
) -> Result<crate::room::NewLink, String> {
    if r.get("reusable").and_then(|v| v.as_bool()) != Some(true) {
        return Err(NO_LINKS.into());
    }
    let (id, secret) = invite_answer(r, role)?;
    let created = r["created"].as_u64().unwrap_or_else(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as u64)
    });
    let expires = r["expires"].as_u64();
    // Such a relay gives a link kept until revoked an expiry a century out, or none: the length
    // asked for has to be the one it set (an hour's slack, for a creation time from this Mac).
    if let Some(ms) = lasts {
        if expires.is_none_or(|e| e.saturating_sub(created) > ms + 3_600_000) {
            return Err(NO_LASTS.into());
        }
    }
    // A link kept until revoked: a relay from before link lengths gave it a far-off expiry.
    Ok((id, secret, created, lasts.and(expires)))
}

/// The relay's answer to a reusable link for `role` asked to stop at `end`. One that stops at any
/// other time, or never, is refused: a relay from before `until` ignores it.
fn link_until_answer(
    r: &serde_json::Value,
    role: crate::room::RoomRole,
    end: u64,
) -> Result<crate::room::NewLink, String> {
    let (id, secret, created, _) = link_answer(r, role, None)?;
    if r["expires"].as_u64() != Some(end) {
        return Err(NO_LASTS.into());
    }
    Ok((id, secret, created, Some(end)))
}

/// What the relay sent back for a link asked to stop at a set time. None when it refused because
/// that time has passed.
fn until_reply(
    r: Result<ureq::Response, ureq::Error>,
) -> Result<Option<serde_json::Value>, String> {
    match r {
        Err(ureq::Error::Status(409, resp)) => {
            let v: serde_json::Value = resp.into_json().unwrap_or_default();
            if v["error"] == "ended" {
                Ok(None)
            } else {
                Err(SHARING_FAILED.into())
            }
        }
        r => r
            .map_err(identity)?
            .into_json()
            .map(Some)
            .map_err(|e| e.to_string()),
    }
}

/// The relay's answer to changing a secret link's length: its new expiry.
fn lasts_answer(r: Result<ureq::Response, ureq::Error>) -> Result<Option<u64>, String> {
    let code = |resp: ureq::Response| {
        resp.into_json::<serde_json::Value>()
            .ok()
            .and_then(|v| v["error"].as_str().map(str::to_string))
            .unwrap_or_default()
    };
    match r {
        Ok(resp) => {
            let v: serde_json::Value = resp.into_json().map_err(|e| e.to_string())?;
            Ok(v["expires"].as_u64())
        }
        Err(ureq::Error::Status(404, resp)) => Err(match code(resp).as_str() {
            "no_invite" => "That link was revoked, so it can't be changed.".into(),
            "no_room" => crate::room::ROOM_GONE.into(),
            _ => NO_LASTS.into(),
        }),
        Err(ureq::Error::Status(400, resp)) => Err(match code(resp).as_str() {
            "bad_lasts" => crate::room::BAD_LASTS.into(),
            other => {
                eprintln!("yoke: the relay answered 400 {other} to a link's length");
                SHARING_FAILED.into()
            }
        }),
        Err(ureq::Error::Status(409, _)) => {
            Err("Only a secret link's length can be changed.".into())
        }
        Err(e) => Err(identity(e)),
    }
}

impl crate::room::Links for Api {
    fn create_link(
        &self,
        role: crate::room::RoomRole,
        lasts: Option<u64>,
    ) -> Result<crate::room::NewLink, String> {
        let mut body = serde_json::json!({ "role": role, "reusable": true });
        // Left out for a link kept until revoked, as every relay takes it.
        if let Some(ms) = lasts {
            body["lasts"] = ms.into();
        }
        let r: serde_json::Value = agent()
            .post(&format!("{}/invites", self.url))
            .set("Authorization", &self.auth()?)
            .send_json(body)
            .map_err(identity)?
            .into_json()
            .map_err(|e| e.to_string())?;
        link_answer(&r, role, lasts).inspect_err(|_| {
            // Nobody will hold this one's link: withdraw it, best effort.
            if let Some(id) = r["id"].as_str() {
                let _ = self.drop_invite(id);
            }
        })
    }

    fn create_link_until(
        &self,
        role: crate::room::RoomRole,
        end: u64,
    ) -> Result<Option<crate::room::NewLink>, String> {
        let sent = agent()
            .post(&format!("{}/invites", self.url))
            .set("Authorization", &self.auth()?)
            .send_json(serde_json::json!({ "role": role, "reusable": true, "until": end }));
        let Some(r) = until_reply(sent)? else {
            return Ok(None);
        };
        link_until_answer(&r, role, end).map(Some).inspect_err(|_| {
            // Nobody will hold this one's link: withdraw it, best effort.
            if let Some(id) = r["id"].as_str() {
                let _ = self.drop_invite(id);
            }
        })
    }

    fn set_lasts(&self, id: &str, lasts: Option<u64>) -> Result<Option<u64>, String> {
        lasts_answer(
            agent()
                .request("PATCH", &format!("{}/invites/{id}", self.url))
                .set("Authorization", &self.auth()?)
                .send_json(serde_json::json!({ "lasts": lasts })),
        )
    }

    fn invites(&self) -> Result<crate::room::InviteList, String> {
        let r = agent()
            .get(&format!("{}/invites", self.url))
            .set("Authorization", &self.auth()?)
            .call();
        if let Err(ureq::Error::Status(404, _)) = r {
            return Err(match gone(r, &["no_room"]) {
                Ok(_) => crate::room::ROOM_GONE.into(),
                Err(_) => NO_LINKS.into(),
            });
        }
        r.map_err(identity)?.into_json().map_err(|e| e.to_string())
    }
}

impl crate::room::KeyRelay for Api {
    fn put_chain(&self, added: &[crate::device::Countersign]) -> Result<(), String> {
        let rows: Vec<_> = added.iter().filter_map(|c| c.wire()).collect();
        agent()
            .put(&format!("{}/chain", self.url))
            .set("Authorization", &self.auth()?)
            .send_json(serde_json::json!({ "rows": rows }))
            .map_err(identity)
            .map(drop)
    }
    fn put_rows(&self, rows: &[crate::device::epochs::KeyRow], signer: &str) -> Result<(), String> {
        let rows: Vec<_> = rows.iter().map(|r| r.wire(signer)).collect();
        agent()
            .put(&format!("{}/keys", self.url))
            .set("Authorization", &self.auth()?)
            .send_json(serde_json::json!({ "rows": rows }))
            .map_err(identity)
            .map(drop)
    }
    fn put_epoch(
        &self,
        epoch: u64,
        announcement: &crate::device::epochs::Announcement,
    ) -> Result<(), String> {
        agent()
            .put(&format!("{}/epochs/{epoch}", self.url))
            .set("Authorization", &self.auth()?)
            .send_json(serde_json::json!({ "announcement": announcement.wire() }))
            .map_err(identity)
            .map(drop)
    }
}

impl Members for Api {
    fn list(&self) -> Result<Vec<Member>, String> {
        #[derive(serde::Deserialize)]
        struct List {
            members: Vec<Member>,
        }
        let r = agent()
            .get(&format!("{}/members", self.url))
            .set("Authorization", &self.auth()?)
            .call();
        if let Err(ureq::Error::Status(404, _)) = r {
            gone(r, &["no_room"])?;
            return Err(crate::room::ROOM_GONE.into());
        }
        let r: List = r
            .map_err(identity)?
            .into_json()
            .map_err(|e| e.to_string())?;
        Ok(r.members)
    }
    fn online(&self) -> Result<bool, String> {
        let r = agent()
            .get(&format!("{}/members", self.url))
            .set("Authorization", &self.auth()?)
            .call();
        if let Err(ureq::Error::Status(404, _)) = r {
            gone(r, &["no_room"])?;
            return Err(crate::room::ROOM_GONE.into());
        }
        let r: serde_json::Value = r
            .map_err(identity)?
            .into_json()
            .map_err(|e| e.to_string())?;
        anyone_online(&r)
    }
    fn admit(&self, member: &str) -> Result<(), String> {
        let member = member_segment(member)?;
        agent()
            .post(&format!("{}/members/{member}/admit", self.url))
            .set("Authorization", &self.auth()?)
            .call()
            .map_err(identity)
            .map(drop)
    }
    fn revoke(&self, member: &str) -> Result<bool, String> {
        let member = member_segment(member)?;
        recorded(
            agent()
                .delete(&format!("{}/members/{member}", self.url))
                .set("Authorization", &self.auth()?)
                .call(),
        )
    }
    fn drop_invite(&self, invite: &str) -> Result<bool, String> {
        Api::drop_invite(self, invite)
    }
    fn links(&self) -> Option<&dyn crate::room::Links> {
        Some(self)
    }
    fn keys(&self) -> Option<&dyn crate::room::KeyRelay> {
        Some(self)
    }
    fn invite(&self, role: crate::room::RoomRole) -> Result<(String, String), String> {
        Api::invite(self, role)
    }
    fn join_requests(&self) -> Result<Vec<crate::room::JoinRequest>, String> {
        #[derive(serde::Deserialize)]
        struct List {
            requests: Vec<crate::room::JoinRequest>,
        }
        // Read from the room's connection loop: a short wait, so pings and presence keep going.
        let r = self
            .brief()
            .get(&format!("{}/join-requests", self.url))
            .set("Authorization", &self.auth()?)
            .call();
        // A relay from before requests to join has none to list.
        if let Err(ureq::Error::Status(404 | 405, _)) = r {
            return Ok(Vec::new());
        }
        let r: List = r
            .map_err(identity)?
            .into_json()
            .map_err(|e| e.to_string())?;
        Ok(r.requests)
    }
    /// `PATCH /api/projects/<room>/name`, which only the room's creator may make. Read from the
    /// room's connection loop: a short wait, so pings and presence keep going.
    fn set_name(&self, name: &str) -> Result<bool, String> {
        let url = self.url.replacen("/api/rooms/", "/api/projects/", 1);
        let r = self
            .brief()
            .request("PATCH", &format!("{url}/name"))
            .set("Authorization", &self.auth()?)
            .send_json(serde_json::json!({ "id": crate::store::new_id(), "name": name }));
        match r {
            Ok(_) => Ok(true),
            // Asking again can't change these: no such route, not the creator, a name it won't take.
            Err(ureq::Error::Status(400 | 403 | 404 | 405, _)) => Ok(false),
            Err(e) => Err(identity(e)),
        }
    }
    fn fresh_connection(&self) {
        self.fresh_brief();
    }
    fn set_join_request(
        &self,
        member: &str,
        status: crate::room::JoinStatus,
    ) -> Result<(), String> {
        let member = member_segment(member)?;
        let r = agent()
            .request("PATCH", &format!("{}/join-requests/{member}", self.url))
            .set("Authorization", &self.auth()?)
            .send_json(serde_json::json!({ "status": status }));
        match r {
            Ok(_) => Ok(()),
            Err(ureq::Error::Status(404, resp)) => {
                let code = resp
                    .into_json::<serde_json::Value>()
                    .ok()
                    .and_then(|v| v["error"].as_str().map(str::to_string));
                Err(match code.as_deref() {
                    Some("no_request") => crate::room::NO_REQUEST,
                    _ => crate::room::NO_JOIN_REQUESTS,
                }
                .into())
            }
            Err(ureq::Error::Status(429, _)) => {
                Err("50 requests to join are already waiting: answer some first.".into())
            }
            Err(e) => Err(identity(e)),
        }
    }
}

pub fn socket_url(room: &Room) -> String {
    let base = room
        .relay
        .replacen("https://", "wss://", 1)
        .replacen("http://", "ws://", 1);
    format!("{base}/api/rooms/{}/ws", room.room)
}

/// The server a room socket's `url` is on: the one its sign-in goes to.
pub(crate) fn socket_server(url: &str) -> String {
    let url = url
        .replacen("wss://", "https://", 1)
        .replacen("ws://", "http://", 1);
    match url.find("/api/rooms/") {
        Some(at) => url[..at].to_string(),
        None => url,
    }
}

/// Frames on their way to the relay. A frame leaves only once a pong confirms
/// the connection carried it; unconfirmed ones go again after a reconnect
/// (guests dedupe by id). One ping at a time, so a pong always answers the ping
/// that counted the frames before it.
#[derive(Default)]
struct Outgoing {
    queue: VecDeque<Frame>,
    /// Parts of Library answers, up to 45 MB of them for one item: each waits for `queue`.
    library: VecDeque<Frame>,
    sent: VecDeque<Frame>,
    awaiting: Option<usize>,
}

impl Outgoing {
    fn add(&mut self, frames: impl IntoIterator<Item = Frame>) {
        for f in frames {
            let body = f.body.as_deref();
            if body.is_some_and(crate::library_room::is_library) {
                self.library.push_back(f);
            } else {
                self.queue.push_back(f);
            }
        }
    }
    /// The next frame to send; `sent` once it was written.
    fn next(&self) -> Option<&Frame> {
        self.queue.front().or(self.library.front())
    }
    fn sent(&mut self) {
        let f = self.queue.pop_front();
        self.sent.extend(f.or_else(|| self.library.pop_front()));
    }
    /// Whether to ping now: none in flight. Counts the frames it will confirm.
    fn ping(&mut self) -> bool {
        let go = self.awaiting.is_none();
        if go {
            self.awaiting = Some(self.sent.len());
        }
        go
    }
    fn pong(&mut self) {
        if let Some(n) = self.awaiting.take() {
            self.sent.drain(..n.min(self.sent.len()));
        }
    }
    /// A new connection: what wasn't confirmed goes first.
    fn reconnect(&mut self) {
        let mut again = std::mem::take(&mut self.sent);
        again.append(&mut self.queue);
        again.append(&mut self.library);
        self.add(again);
        self.awaiting = None;
    }
}

/// Keep `room` connected until `stop`: reconnect with exponential backoff, and
/// send what arrives on `outbox` (frames the host's own actions produced).
/// Frames not yet sent wait for the next connection. `changed` is called when
/// a guest frame changed the room or the thread, or the room went on or offline.
/// Each connection authenticates with a fresh `token`, so one closed for an
/// expired token (4002) comes back signed in again.
/// `aside` reads the project on threads of its own, so a slow read doesn't hold up the
/// connection; without it `sous` reads in place.
#[allow(clippy::too_many_arguments)]
pub fn run(
    room: &Mutex<HostRoom>,
    sous: &dyn Sous,
    aside: Option<&(dyn Sous + Sync)>,
    members: &dyn Members,
    token: &Token,
    url: &str,
    outbox: &Receiver<Frame>,
    stop: &AtomicBool,
    online: &AtomicBool,
    changed: &dyn Fn(),
) {
    // one-shot: its readers end with this `run`, which the stop ends
    std::thread::scope(|s| {
        let reads = [false, true].map(|snapshots| {
            let (tell, found) = channel();
            let start: Box<dyn Fn() + '_> = match aside {
                Some(sous) => {
                    let (ask, asked) = channel::<()>();
                    s.spawn(move || {
                        for () in asked {
                            if tell.send(look(room, sous, snapshots, stop)).is_err() {
                                return;
                            }
                        }
                    });
                    Box::new(move || ask.send(()).expect("the room's reader is running"))
                }
                None => Box::new(move || {
                    let _ = tell.send(look(room, sous, snapshots, stop));
                }),
            };
            Read {
                start,
                found,
                reading: Cell::new(false),
            }
        });
        keep_connected(
            room, sous, &reads, members, token, url, outbox, stop, online, changed,
        );
    });
}

/// One kind of read of the project, at most one at a time: the thread, or the thread and the
/// tasks and agents. Apart, so a slow tracker doesn't hold back what the agents say.
struct Read<'a> {
    start: Box<dyn Fn() + 'a>,
    found: Receiver<Gathered>,
    reading: Cell<bool>,
}

impl Read<'_> {
    /// Start a read once one is `due`, and take what one has found.
    fn next(&self, due: bool) -> Option<Gathered> {
        if due && !self.reading.replace(true) {
            (self.start)();
        }
        let found = match self.found.try_recv() {
            Ok(g) => g,
            Err(TryRecvError::Empty) => return None,
            Err(TryRecvError::Disconnected) => panic!("the room's reader ended"),
        };
        self.reading.set(false);
        Some(found)
    }
}

/// One look at the project for the room, without the room locked.
fn look(room: &Mutex<HostRoom>, sous: &dyn Sous, snapshots: bool, stop: &AtomicBool) -> Gathered {
    look_for(room, sous, snapshots, stop, SHRINK_FOR)
}

/// `look`, with `shrink_for` to make pictures smaller in.
pub(crate) fn look_for(
    room: &Mutex<HostRoom>,
    sous: &dyn Sous,
    snapshots: bool,
    stop: &AtomicBool,
    shrink_for: Duration,
) -> Gathered {
    let lock = || room.lock().unwrap_or_else(|e| e.into_inner());
    let mut found = crate::room::gather(sous, snapshots, &|beads| lock().due(beads));
    let deadline = Instant::now() + shrink_for;
    // Their own statements: a guard taken in `shrink`'s arguments would be held throughout.
    let from = lock().shown();
    let again = (found.events()).map_or_else(Default::default, |e| lock().going_again(e));
    found.shrink(from, &again, &|| {
        stop.load(Ordering::Relaxed) || Instant::now() >= deadline
    });
    found
}

#[allow(clippy::too_many_arguments)]
fn keep_connected(
    room: &Mutex<HostRoom>,
    sous: &dyn Sous,
    reads: &[Read; 2],
    members: &dyn Members,
    token: &Token,
    url: &str,
    outbox: &Receiver<Frame>,
    stop: &AtomicBool,
    online: &AtomicBool,
    changed: &dyn Fn(),
) {
    let mut out = Outgoing::default();
    let mut backoff = Duration::from_secs(1);
    while !stop.load(Ordering::Relaxed) {
        let (greeted, r) = session(
            room, sous, reads, members, token, url, outbox, stop, online, changed, &mut out,
        );
        out.reconnect();
        if let Err(e) = r {
            eprintln!("yoke: room connection: {e}");
        }
        let ended = {
            let mut h = room.lock().unwrap_or_else(|e| e.into_inner());
            h.lost_track();
            h.is_closed() || h.is_cut_off()
        };
        if online.swap(false, Ordering::Relaxed) || ended {
            changed();
        }
        if ended {
            return;
        }
        // Only a session the relay accepted resets the wait.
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

/// Read the requests to join, without the room locked, and tell the window when that changed what
/// it shows. A failed read keeps the last one.
/// Whether the relay's member list (`GET .../members`) says someone let in is connected. An
/// error when a row doesn't say, as from a relay that predates the `online` field.
fn anyone_online(list: &serde_json::Value) -> Result<bool, String> {
    let rows = list["members"]
        .as_array()
        .ok_or("a member list without members")?;
    let mut any = false;
    for row in rows {
        let online = row["online"]
            .as_bool()
            .ok_or("a member list that doesn't say who is connected")?;
        any |= online && row["admitted"].as_bool() == Some(true);
    }
    Ok(any)
}

/// When the host's heartbeat goes: only while someone let in may be connected to hear it.
struct Beat {
    /// Whether someone let in is connected, as the relay's member list last said; None while it
    /// couldn't say, which keeps the heartbeat going.
    others: Option<bool>,
    /// When a guest last sent something.
    guest: Option<Instant>,
    sent: Instant,
}

impl Beat {
    fn new(now: Instant) -> Self {
        Self {
            others: None,
            guest: None,
            sent: now,
        }
    }
    /// The member list's answer to a read started at `asked`: a guest heard from since then is
    /// connected whatever the list says.
    fn read(&mut self, online: Result<bool, String>, asked: Instant) {
        let heard = self.guest.is_some_and(|t| t >= asked);
        self.others = match online {
            Ok(any) => Some(any || heard),
            Err(e) => {
                eprintln!("yoke: reading who is in the room: {e}");
                None
            }
        };
    }
    fn heard(&mut self, now: Instant) {
        self.guest = Some(now);
        self.others = Some(true);
    }
    fn due(&self, now: Instant) -> bool {
        self.others != Some(false) && now.duration_since(self.sent) >= PRESENCE_EVERY
    }
    fn answer_due(&self, now: Instant) -> bool {
        now.duration_since(self.sent) >= PRESENCE_ANSWER_GAP
    }
    fn sent(&mut self, now: Instant) {
        self.sent = now;
    }
}

pub(crate) fn poll_requests(room: &Mutex<HostRoom>, members: &dyn Members, changed: &dyn Fn()) {
    let lock = || room.lock().unwrap_or_else(|e| e.into_inner());
    let before = lock().answers();
    match members.join_requests() {
        Ok(list) => {
            lock().join_read_ok();
            if lock().set_requests(list, before) {
                changed();
            }
        }
        // One read lost to a slow moment is tried again within the minute; say so only when the
        // next one fails too.
        Err(e) => {
            if lock().join_read_failed() {
                eprintln!("yoke: reading the requests to join failed twice in a row: {e}");
            }
        }
    }
}

/// Have the relay keep the project's name when it isn't the one last sent, so the web app lists a
/// project still on this Mac by name. A failed send is tried again at the next poll.
pub(crate) fn send_name(room: &Mutex<HostRoom>, sous: &dyn Sous, members: &dyn Members) {
    let lock = || room.lock().unwrap_or_else(|e| e.into_inner());
    let Some(name) = sous.project_name().and_then(|n| lock().name_due(&n)) else {
        return;
    };
    match members.set_name(&name) {
        Ok(true) => lock().name_kept(name),
        Ok(false) => lock().name_refused(name),
        Err(e) => eprintln!("yoke: keeping the project's name on the relay: {e}"),
    }
}

pub(crate) type Socket = tungstenite::WebSocket<MaybeTlsStream<TcpStream>>;

/// The `since` a one-shot connection asks with, so the relay replays nothing: the largest
/// integer it reads as exact.
const REPLAY_NOTHING: u64 = (1 << 53) - 1;
/// The longest a one-shot connection waits for the relay's hello, or its pong.
const POST_WAIT: Duration = Duration::from_secs(15);

/// Send `frames` to room `room` on `relay`, as its host, over one short connection; Ok once a
/// pong says the relay took them all. A frame the relay refuses ends it with the relay's code.
pub fn post_frames(relay: &str, room: &str, token: &Token, frames: &[Frame]) -> Result<(), String> {
    let token = token(relay)?;
    let base = relay
        .trim_end_matches('/')
        .replacen("https://", "wss://", 1)
        .replacen("http://", "ws://", 1);
    let mut ws = connect(&format!("{base}/api/rooms/{room}/ws"))?;
    let auth = serde_json::json!({"type": "auth", "token": token, "since": REPLAY_NOTHING});
    ws.send(Message::text(auth.to_string()))
        .map_err(|e| e.to_string())?;
    let wait = |ws: &mut Socket, done: &dyn Fn(&Message) -> bool| -> Result<(), String> {
        let until = Instant::now() + POST_WAIT;
        while Instant::now() < until {
            match ws.read() {
                Ok(Message::Close(c)) => {
                    return Err(format!(
                        "the relay closed the connection ({})",
                        c.map_or(0, |c| u16::from(c.code))
                    ))
                }
                Ok(m) if done(&m) => return Ok(()),
                Ok(Message::Text(t)) => {
                    if let Ok(f) = serde_json::from_str::<Frame>(&t) {
                        if f.kind == "error" {
                            return Err(format!(
                                "the relay refused a frame ({})",
                                f.error.unwrap_or_default()
                            ));
                        }
                    }
                }
                Ok(_) => {}
                Err(tungstenite::Error::Io(e))
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) => {}
                Err(e) => return Err(e.to_string()),
            }
        }
        Err("no answer from the relay".into())
    };
    let hello = |m: &Message| match m {
        Message::Text(t) => serde_json::from_str::<Frame>(t).is_ok_and(|f| f.kind == "hello"),
        _ => false,
    };
    wait(&mut ws, &hello)?;
    for f in frames {
        ws.send(Message::text(
            serde_json::to_string(f).expect("serializable"),
        ))
        .map_err(|e| e.to_string())?;
    }
    ws.send(Message::Ping(Default::default()))
        .map_err(|e| e.to_string())?;
    wait(&mut ws, &|m| matches!(m, Message::Pong(_)))?;
    let _ = ws.close(None);
    Ok(())
}

pub(crate) fn connect(url: &str) -> Result<Socket, String> {
    let uri: tungstenite::http::Uri = url
        .parse()
        .map_err(|e| format!("bad server address: {e}"))?;
    let host = uri.host().ok_or("bad server address")?;
    let port = uri
        .port_u16()
        .unwrap_or(if uri.scheme_str() == Some("wss") {
            443
        } else {
            80
        });
    let mut last = String::from("the server's address didn't resolve");
    let mut tcp = None;
    for addr in (host, port).to_socket_addrs().map_err(|e| e.to_string())? {
        match TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT) {
            Ok(s) => {
                tcp = Some(s);
                break;
            }
            Err(e) => last = e.to_string(),
        }
    }
    let tcp = tcp.ok_or(last)?;
    tcp.set_read_timeout(Some(CONNECT_TIMEOUT))
        .and_then(|()| tcp.set_write_timeout(Some(CONNECT_TIMEOUT)))
        .map_err(|e| e.to_string())?;
    let (ws, _) = tungstenite::client_tls(url, tcp).map_err(|e| match e {
        tungstenite::HandshakeError::Failure(e) => refused(e),
        e => e.to_string(),
    })?;
    read_for(&ws, READ_EVERY)?;
    Ok(ws)
}

/// A failed upgrade, with the relay's error code when its answer names one (`room_unavailable`),
/// so the log says why. The `x-yoke-error` header comes with the status line; the JSON body may
/// arrive after the client stopped reading. Only a plain name is kept: nothing else is logged.
fn refused(e: tungstenite::Error) -> String {
    let plain = |c: &str| {
        (1..=40).contains(&c.len()) && c.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
    };
    let code = match &e {
        tungstenite::Error::Http(r) => r
            .headers()
            .get("x-yoke-error")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string)
            .or_else(|| {
                let body =
                    serde_json::from_slice::<serde_json::Value>(r.body().as_deref()?).ok()?;
                body["error"].as_str().map(str::to_string)
            })
            .filter(|c| plain(c)),
        _ => None,
    };
    match code {
        Some(c) => format!("{e} ({c})"),
        None => e.to_string(),
    }
}

/// A second handle on `ws`'s connection, so Stop can shut it down while a write is blocked.
pub(crate) fn tcp_of(ws: &Socket) -> Option<TcpStream> {
    match ws.get_ref() {
        MaybeTlsStream::Plain(s) => s.try_clone().ok(),
        MaybeTlsStream::Rustls(s) => s.get_ref().try_clone().ok(),
        _ => None,
    }
}

/// How long a read on `ws` waits for something to arrive.
pub(crate) fn read_for(ws: &Socket, wait: Duration) -> Result<(), String> {
    match ws.get_ref() {
        MaybeTlsStream::Plain(s) => s.set_read_timeout(Some(wait)),
        MaybeTlsStream::Rustls(s) => s.get_ref().set_read_timeout(Some(wait)),
        _ => Ok(()),
    }
    .map_err(|e| e.to_string())
}

/// One connection: whether the relay said hello, and how it ended.
#[allow(clippy::too_many_arguments)]
fn session(
    room: &Mutex<HostRoom>,
    sous: &dyn Sous,
    [thread, tasks]: &[Read; 2],
    members: &dyn Members,
    token: &Token,
    url: &str,
    outbox: &Receiver<Frame>,
    stop: &AtomicBool,
    online: &AtomicBool,
    changed: &dyn Fn(),
    out: &mut Outgoing,
) -> (bool, Result<(), String>) {
    let lock = || room.lock().unwrap_or_else(|e| e.into_inner());
    let token = match token(&socket_server(url)) {
        Ok(t) => t,
        Err(e) => return (false, Err(format!("not signed in: {e}"))),
    };
    // When the last thing the relay is asked to answer was sent, counting sleep.
    let mut asked = crate::yoked::work::clock();
    let mut ws = match connect(url) {
        Ok(ws) => ws,
        Err(e) => return (false, Err(e)),
    };
    members.fresh_connection();
    let auth = lock().auth(&token);
    if let Err(e) = ws.send(Message::text(auth)) {
        return (false, Err(e.to_string()));
    }
    let mut greeted = false;
    let (mut ticked, mut snapped, mut heard, mut pinged) = (
        Instant::now() - TICK,
        Instant::now() - SNAPSHOT_EVERY,
        Instant::now(),
        Instant::now(),
    );
    let mut beat = Beat::new(Instant::now());
    let presence = || Message::text(serde_json::to_string(&lock().presence()).unwrap_or_default());
    let mut resnapped = Instant::now() - RESNAPSHOT_EVERY;
    let mut polled = Instant::now() - JOIN_REQUESTS_EVERY;
    let mut rekeyed = Instant::now();
    let end = |greeted: bool, r: Result<(), String>| (greeted, r);
    loop {
        if stop.load(Ordering::Relaxed) {
            let _ = ws.close(None);
            return end(greeted, Ok(()));
        }
        if heard.elapsed() >= DEAD_AFTER {
            return end(greeted, Err("no word from the relay; reconnecting".into()));
        }
        out.queue.extend(outbox.try_iter());
        // Not stored by the relay, so sent outside the confirmed queue; ahead of
        // the slow polling below.
        if greeted && beat.due(Instant::now()) {
            beat.sent(Instant::now());
            if let Err(e) = ws.send(presence()) {
                return end(greeted, Err(e.to_string()));
            }
        }
        if greeted && polled.elapsed() >= JOIN_REQUESTS_EVERY {
            polled = Instant::now();
            poll_requests(room, members, changed);
            send_name(room, sous, members);
            let asked = Instant::now();
            beat.read(members.online(), asked);
        }
        if greeted && rekeyed.elapsed() >= KEY_CHANGE_EVERY {
            rekeyed = Instant::now();
            // A change that stopped (the relay refused or timed out) leaves the room frozen; it
            // goes on here, not only at the next connect.
            if let Err(e) = lock().retry_key_change(members) {
                eprintln!("yoke: changing the room's key: {e}");
            }
        }
        if greeted && resnapped.elapsed() >= RESNAPSHOT_EVERY {
            resnapped = Instant::now();
            lock().forget_snapshots();
            snapped = Instant::now() - SNAPSHOT_EVERY;
        }
        if greeted {
            // What a read finds once everything is stopped is neither shared nor posted.
            let running = |_: &Gathered| !stop.load(Ordering::Relaxed);
            let news = thread.next(ticked.elapsed() >= TICK);
            if let Some(found) = news.filter(running) {
                out.queue.extend(lock().apply(found));
                if lock().retry_host_replies(sous) {
                    changed();
                }
                let released = lock().release_passing(sous);
                let hires = lock().take_hires_changed();
                if !released.is_empty() || hires {
                    out.queue.extend(released);
                    changed();
                }
                let (asked, settled) = lock().settle_asked(crate::chat::now_ms(), sous);
                out.queue.extend(asked);
                if settled {
                    changed();
                }
                ticked = Instant::now();
            }
            let pictures = lock().pictures_read();
            out.add(pictures);
            let seen = tasks.next(snapped.elapsed() >= SNAPSHOT_EVERY);
            if let Some(found) = seen.filter(running) {
                out.queue.extend(lock().apply(found));
                snapped = Instant::now();
            }
        }
        if pinged.elapsed() >= PING_EVERY && out.ping() {
            pinged = Instant::now();
            asked = crate::yoked::work::clock();
            if let Err(e) = ws.send(Message::Ping(Vec::new())) {
                return end(greeted, Err(e.to_string()));
            }
        }
        // With Library parts to send, only take what has already arrived.
        let sending = greeted && !out.library.is_empty();
        let wait = if sending {
            Duration::from_millis(1)
        } else {
            READ_EVERY
        };
        if let Err(e) = read_for(&ws, wait) {
            return end(greeted, Err(e));
        }
        match ws.read() {
            Ok(m) => {
                heard = Instant::now();
                match m {
                    Message::Text(t) => match serde_json::from_str::<Frame>(&t) {
                        Ok(f) if f.kind == "hello" => {
                            greeted = true;
                            // What a read found while away can be hours old by now.
                            thread.next(false);
                            tasks.next(false);
                            // Its seq marks where the backlog of what came while away ends.
                            {
                                let mut h = lock();
                                h.on_frame(f, sous, members);
                                h.confirm(asked);
                            }
                            // Announce at once, before the member list is read.
                            beat.sent(Instant::now());
                            if let Err(e) = ws.send(presence()) {
                                return end(greeted, Err(e.to_string()));
                            }
                            online.store(true, Ordering::Relaxed);
                            changed();
                            // Invites outlive the backlog: catch anyone whose `member` frame
                            // aged out. Read without the room locked, as it can be slow.
                            let before = lock().changes();
                            match members.list() {
                                Ok(list) => lock().merge_read(list, before),
                                Err(e) => eprintln!("yoke: listing room members: {e}"),
                            }
                            changed();
                        }
                        Ok(f) if f.kind == "member" => {
                            // Someone a live link lets in hears about the messages it released.
                            let replies = lock().on_frame(f, sous, members);
                            changed();
                            out.add(replies);
                        }
                        Ok(f) if lock().guest_here(&f) => {
                            beat.heard(Instant::now());
                            if beat.answer_due(Instant::now()) {
                                beat.sent(Instant::now());
                                if let Err(e) = ws.send(presence()) {
                                    return end(greeted, Err(e.to_string()));
                                }
                            }
                        }
                        Ok(f) => {
                            if f.from
                                .as_deref()
                                .is_some_and(|m| m != crate::room::HOST && m != crate::room::RELAY)
                            {
                                beat.heard(Instant::now());
                            }
                            // An ask for the room key has no answer before Admit, but whoever sent
                            // it now waits for one.
                            let sent = f.kind == "send" || f.kind == crate::dm::KIND;
                            let replies = lock().on_frame(f, sous, members);
                            if sent || !replies.is_empty() {
                                changed();
                            }
                            out.add(replies);
                        }
                        Err(e) => eprintln!("yoke: an unreadable relay frame: {e}"),
                    },
                    Message::Pong(_) => {
                        out.pong();
                        lock().confirm(asked);
                    }
                    Message::Close(c) => {
                        if c.as_ref()
                            .is_some_and(|c| u16::from(c.code) == CLOSE_DELETED)
                        {
                            // Deleted on the relay: its record and key are no use any more.
                            if let Err(e) = lock().close() {
                                eprintln!("yoke: forgetting a deleted room: {e}");
                            }
                        } else if c.as_ref().is_some_and(|c| u16::from(c.code) == 4004) {
                            lock().cut_off();
                        }
                        return end(greeted, closed(greeted, c.as_ref()));
                    }
                    _ => {}
                }
            }
            Err(tungstenite::Error::Io(e))
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) => {}
            Err(e) => return end(greeted, Err(e.to_string())),
        }
        if greeted {
            while let Some(f) = out.next() {
                if let Err(e) = ws.send(Message::text(
                    serde_json::to_string(f).expect("serializable"),
                )) {
                    return end(greeted, Err(e.to_string()));
                }
                // One Library part per pass: a big item takes a while on a slow upload, and
                // chat, canvas, pings and Stop go on between its parts.
                let library = out.queue.is_empty();
                out.sent();
                if library {
                    break;
                }
            }
        }
    }
}

/// Why the relay closed a socket, in words for the log. Each case but a deleted room and a
/// host out of the room's organization reconnects; 4002 (token expired) does so with a fresh token.
fn closed(greeted: bool, c: Option<&tungstenite::protocol::CloseFrame>) -> Result<(), String> {
    match c.map(|c| u16::from(c.code)) {
        Some(4002) => Err("the relay's sign-in expired; reconnecting with a fresh one".into()),
        Some(4004) => Err(
            "the relay says you're no longer in the project's organization; not reconnecting"
                .into(),
        ),
        Some(4013) => Err("the relay can't reach Yoke's sign-in service; retrying".into()),
        Some(CLOSE_DELETED) => Err("sharing for this project was deleted; not reconnecting".into()),
        Some(4001) if !greeted => Err("the relay refused the owner's sign-in".into()),
        _ if greeted => Ok(()),
        _ => Err("the relay closed the connection before saying hello".into()),
    }
}

#[cfg(test)]
pub(crate) use tests::{json_reply, keep_alive_relay, read_whole};
#[cfg(test)]
mod tests {
    use super::*;
    use crate::room::tests::{acks, host_room, library_ask, sam, send, FakeSous};
    use crate::room::Ack;
    use std::net::TcpListener;
    use std::sync::mpsc;

    /// A token that records which server it was asked for, and is refused.
    fn refused_token() -> (Token, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        let asked = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = std::sync::Arc::clone(&asked);
        let token: Token = std::sync::Arc::new(move |server| {
            log.lock().unwrap().push(server.to_string());
            Err("not this server's sign-in".into())
        });
        (token, asked)
    }

    #[test]
    fn each_request_asks_for_the_token_of_the_server_it_goes_to_and_sends_nothing_without_one() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        l.set_nonblocking(true).unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let (token, asked) = refused_token();
        let room = crate::room::new_room("P", &format!("{base}/"), "r1", "org_1", 0);
        let api = Api::with_token(&room, token.clone());
        type Call<'a> = Box<dyn Fn() -> bool + 'a>;
        let calls: Vec<(&str, Call)> = vec![
            (
                "owned_rooms",
                Box::new(|| owned_rooms(&base, &token).is_err()),
            ),
            (
                "delete_room",
                Box::new(|| delete_room(&base, &token, &"a".repeat(32)).is_err()),
            ),
            (
                "leave_room",
                Box::new(|| leave_room(&base, &token, "r1", None).is_err()),
            ),
            (
                "profile_changed",
                Box::new(|| profile_changed(&base, &token, "r1").is_err()),
            ),
            (
                "create",
                Box::new(|| create(&base, &token, "org_1").is_err()),
            ),
            (
                "share_project",
                Box::new(|| share_project(&base, &token, None).is_err()),
            ),
            (
                "post_frames",
                Box::new(|| post_frames(&base, "r1", &token, &[]).is_err()),
            ),
            (
                "invite",
                Box::new(|| api.invite(crate::room::RoomRole::Owner).is_err()),
            ),
            (
                "create_link_until",
                Box::new(|| {
                    let role = crate::room::RoomRole::Viewer;
                    crate::room::Links::create_link_until(&api, role, 4_000_000_000_000).is_err()
                }),
            ),
            (
                "set_name",
                Box::new(|| api.set_name("Launch plan").is_err()),
            ),
            (
                "put_rows",
                Box::new(|| crate::room::KeyRelay::put_rows(&api, &[], "signer").is_err()),
            ),
            (
                "list_streams",
                Box::new(|| crate::streams::StreamApi::list_streams(&api).is_err()),
            ),
            (
                "sign_in",
                Box::new(|| crate::streams::StreamApi::sign_in(&api).is_err()),
            ),
            (
                "project_person",
                Box::new(|| {
                    let project = crate::project_tasks::Project::new(&base, "r1", token.clone());
                    crate::project_tasks::Server::person(&project).is_none()
                }),
            ),
            (
                "online",
                Box::new(|| crate::room::Members::online(&api).is_err()),
            ),
            (
                "put_epoch",
                Box::new(|| {
                    let announcement: crate::device::epochs::Announcement =
                        serde_json::from_value(serde_json::json!({
                            "body": {"room": "r1", "epoch": 2, "fingerprint": "f", "last_seq": 0, "host": "h"},
                            "sig": "s",
                        }))
                        .unwrap();
                    crate::room::KeyRelay::put_epoch(&api, 2, &announcement).is_err()
                }),
            ),
        ];
        for (what, call) in calls {
            let before = asked.lock().unwrap().len();
            assert!(call(), "{what} went on without a token");
            assert!(
                asked.lock().unwrap().len() > before,
                "{what} didn't ask for a token"
            );
        }
        let asked = asked.lock().unwrap();
        assert!(asked.iter().all(|s| *s == base), "{asked:?}");
        assert!(l.accept().is_err(), "a request went out without a token");
    }

    #[test]
    fn a_token_refused_for_its_server_says_so_and_any_other_failure_reads_as_before() {
        let refused = crate::auth::AuthError::NotCovered("https://my.server".into()).to_string();
        assert_eq!(token_refusal(refused.clone(), "Log in."), refused);
        assert!(refused.contains("https://my.server"));
        assert_eq!(token_refusal("signed out".into(), "Log in."), "Log in.");
        assert_eq!(
            RoomError::before_sending(refused.clone()),
            RoomError::refused(refused)
        );
    }

    #[test]
    fn a_room_socket_names_the_server_it_connects_to() {
        assert_eq!(
            socket_server("wss://yoke.is/api/rooms/r1/ws"),
            PRODUCTION_RELAY
        );
        assert_eq!(
            socket_server("ws://127.0.0.1:8787/api/rooms/r1/ws"),
            "http://127.0.0.1:8787"
        );
        let room = crate::room::new_room("P", STAGING_RELAY, "r1", "org_1", 0);
        assert_eq!(socket_server(&socket_url(&room)), STAGING_RELAY);
    }

    #[test]
    fn answering_a_request_to_join_says_why_the_relay_refused() {
        use crate::room::JoinStatus;
        let (base, rx) = reply_each(vec![
            "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n".into(),
            json_reply("404 Not Found", r#"{"error":"no_request"}"#),
            json_reply("404 Not Found", "{}"),
            json_reply("429 Too Many Requests", r#"{"error":"requests_full"}"#),
            json_reply("404 Not Found", "{}"),
        ]);
        let room = crate::room::new_room("P", &base, "r1", "org_1", 0);
        let token: Token = std::sync::Arc::new(|_| Ok("fake-clerk-token".into()));
        let api = Api::with_token(&room, token);
        api.set_join_request("user_a", JoinStatus::Dismissed)
            .unwrap();
        assert_eq!(
            rx.recv().unwrap(),
            "PATCH /api/rooms/r1/join-requests/user_a HTTP/1.1"
        );
        let refused = |s| api.set_join_request("user_a", s).unwrap_err();
        assert_eq!(refused(JoinStatus::Open), crate::room::NO_REQUEST);
        assert_eq!(refused(JoinStatus::Open), crate::room::NO_JOIN_REQUESTS);
        assert!(refused(JoinStatus::Open).contains("50 requests"));
        // A relay from before requests to join lists none.
        assert_eq!(api.join_requests(), Ok(Vec::new()));
        assert!(api
            .set_join_request("not a user", JoinStatus::Open)
            .is_err());
    }

    #[test]
    fn a_countersigned_addition_is_put_to_the_rooms_chain() {
        use crate::device::{DeviceKey, HostChains};
        use crate::room::KeyRelay;
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let (tx, rx) = mpsc::channel();
        // one-shot: a test's stand-in relay, for one request
        std::thread::spawn(move || {
            let (mut tcp, _) = l.accept().unwrap();
            let _ = tx.send(read_whole(&mut tcp));
            let reply = "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n";
            let _ = std::io::Write::write_all(&mut tcp, reply.as_bytes());
        });
        let (host, ann) = (DeviceKey::random(), DeviceKey::random());
        let added = HostChains::new("r1")
            .admit_device(&host, "user_ann", ann.public(), "Ann's MacBook", 1)
            .unwrap();
        (Api::at(&base, "r1", tokens()))
            .put_chain(std::slice::from_ref(&added))
            .unwrap();
        let asked = rx.recv_timeout(Duration::from_secs(5)).expect("a request");
        let (head, body) = asked.split_once("\r\n\r\n").unwrap();
        assert!(head.starts_with("PUT /api/rooms/r1/chain HTTP"), "{head}");
        assert!(head.contains("Bearer host-1"), "{head}");
        let body: serde_json::Value = serde_json::from_str(body).unwrap();
        assert_eq!(body.as_object().unwrap().len(), 1);
        assert_eq!(body["rows"], serde_json::json!([added.wire().unwrap()]));
        assert_eq!(body["rows"][0]["device"], ann.id());
    }

    /// A stand-in relay that keeps each connection open and answers every request with an empty
    /// list of requests to join: its address, how many connections it took, and each request line.
    pub(crate) fn keep_alive_relay() -> (
        String,
        std::sync::Arc<std::sync::atomic::AtomicUsize>,
        mpsc::Receiver<String>,
    ) {
        use std::io::{BufRead, BufReader, Write};
        use std::sync::atomic::Ordering;
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let opened = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (tx, rx) = mpsc::channel();
        let count = std::sync::Arc::clone(&opened);
        // one-shot: a test's stand-in relay, for a few connections
        std::thread::spawn(move || {
            for conn in l.incoming().take(4).flatten() {
                count.fetch_add(1, Ordering::SeqCst);
                let tx = tx.clone();
                // one-shot: answers one connection's requests until the client closes it
                std::thread::spawn(move || {
                    let mut out = conn.try_clone().unwrap();
                    let mut lines = BufReader::new(conn);
                    loop {
                        let mut first = String::new();
                        if lines.read_line(&mut first).unwrap_or(0) == 0 {
                            return;
                        }
                        let mut header = String::new();
                        while lines.read_line(&mut header).is_ok() && header != "\r\n" {
                            header.clear();
                        }
                        let _ = tx.send(first.trim_end().to_string());
                        let body = r#"{"requests":[]}"#;
                        let _ = write!(
                            out,
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                            body.len()
                        );
                    }
                });
            }
        });
        (base, opened, rx)
    }

    #[test]
    fn reads_of_the_requests_to_join_reuse_one_connection_to_the_relay() {
        use std::sync::atomic::Ordering;
        let (base, opened, rx) = keep_alive_relay();
        let token: Token = std::sync::Arc::new(|_| Ok("fake-clerk-token".into()));
        let room = crate::room::new_room("P", &base, "r1", "org_1", 0);
        let api = Api::with_token(&room, token.clone());
        assert_eq!(api.join_requests(), Ok(Vec::new()));
        assert_eq!(api.join_requests(), Ok(Vec::new()));
        // The room kept for the project's links, on the same relay, reads through it too.
        let links = crate::room::new_room("P", &base, "r2", "org_1", 0);
        assert_eq!(api.alongside(&links, token).join_requests(), Ok(Vec::new()));
        assert_eq!(
            rx.recv().unwrap(),
            "GET /api/rooms/r1/join-requests HTTP/1.1"
        );
        assert_eq!(
            rx.recv().unwrap(),
            "GET /api/rooms/r1/join-requests HTTP/1.1"
        );
        assert_eq!(
            rx.recv().unwrap(),
            "GET /api/rooms/r2/join-requests HTTP/1.1"
        );
        assert_eq!(
            opened.load(Ordering::SeqCst),
            1,
            "a second read opened a new connection"
        );
        // Once the room's socket connects again, the kept connection isn't trusted.
        crate::room::Members::fresh_connection(&api);
        assert_eq!(api.join_requests(), Ok(Vec::new()));
        assert_eq!(opened.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn a_failed_read_of_the_requests_to_join_is_logged_only_when_the_one_before_failed_too() {
        let d = tempfile::tempdir().unwrap();
        let mut room = host_room(d.path());
        assert!(!room.join_read_failed(), "one failure is only counted");
        assert!(room.join_read_failed(), "the second in a row is told");
        assert!(room.join_read_failed());
        room.join_read_ok();
        assert!(
            !room.join_read_failed(),
            "a read that went through starts the count again"
        );
    }

    #[test]
    fn a_streams_changes_name_what_they_undo_and_the_servers_answers_are_told_apart() {
        use crate::item_shares::Visibility;
        use crate::streams::{Answer, StreamApi};
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let (tx, rx) = mpsc::channel();
        let replies = [
            json_reply("200 OK", r#"{"state":"paused","number":3}"#),
            json_reply("200 OK", r#"{"state":"live","number":3}"#),
            json_reply("200 OK", r#"{"visibility":"members","number":1}"#),
            json_reply("409 Conflict", r#"{"error":"late_change"}"#),
            json_reply("404 Not Found", r#"{"error":"not_found"}"#),
            json_reply("404 Not Found", "a proxy's page"),
            json_reply("200 OK", "{}"),
        ];
        std::thread::spawn(move || {
            for reply in replies {
                let (mut tcp, _) = l.accept().unwrap();
                let _ = tx.send(read_whole(&mut tcp));
                let _ = std::io::Write::write_all(&mut tcp, reply.as_bytes());
            }
        });
        let token: Token = std::sync::Arc::new(|_| Ok("fake-clerk-token".into()));
        let api = Api::at(&base, "r1", token);
        let id = "0123456789abcdef0123456789abcdef";
        let sent = || -> serde_json::Value {
            let whole = rx.recv().unwrap();
            let line = format!("PATCH /api/rooms/r1/streams/{id} HTTP/1.1\r\n");
            assert!(whole.starts_with(&line), "{whole}");
            serde_json::from_str(whole.split_once("\r\n\r\n").unwrap().1).unwrap()
        };
        assert_eq!(api.set_stream_paused(id, true, None), Ok(Answer::Holds(3)));
        assert_eq!(sent(), serde_json::json!({ "state": "paused" }));
        assert_eq!(
            api.set_stream_paused(id, false, Some(3)),
            Ok(Answer::Holds(3))
        );
        assert_eq!(sent(), serde_json::json!({ "state": "live", "undoes": 3 }));
        assert_eq!(
            api.set_stream_visibility(id, Visibility::Members, None),
            Ok(Answer::Holds(1))
        );
        assert_eq!(sent(), serde_json::json!({ "visibility": "members" }));
        assert_eq!(
            api.set_stream_visibility(id, Visibility::Anyone, Some(1)),
            Ok(Answer::Late)
        );
        assert_eq!(
            sent(),
            serde_json::json!({ "visibility": "anyone", "undoes": 1 })
        );
        assert_eq!(api.set_stream_paused(id, true, None), Ok(Answer::Ended));
        assert!(api.set_stream_paused(id, true, None).is_err());
        assert!(api.set_stream_paused(id, true, None).is_err(), "no number");
    }

    #[test]
    fn the_projects_name_goes_to_its_project_route_and_a_lasting_refusal_is_told_apart() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let (tx, rx) = mpsc::channel();
        // one-shot: a test's stand-in relay, for three requests
        std::thread::spawn(move || {
            for status in ["200 OK", "403 Forbidden", "503 Service Unavailable"] {
                let (mut tcp, _) = l.accept().unwrap();
                let _ = tx.send(read_whole(&mut tcp));
                let reply = json_reply(status, r#"{"seq":1}"#);
                let _ = std::io::Write::write_all(&mut tcp, reply.as_bytes());
            }
        });
        let room = crate::room::new_room("P", &base, "r1", "org_1", 0);
        let token: Token = std::sync::Arc::new(|_| Ok("fake-clerk-token".into()));
        let api = Api::with_token(&room, token);
        assert_eq!(api.set_name("Launch plan"), Ok(true));
        let sent = rx.recv().unwrap();
        assert!(
            sent.starts_with("PATCH /api/projects/r1/name HTTP/1.1\r\n"),
            "{sent}"
        );
        assert!(
            sent.to_ascii_lowercase()
                .contains("\r\nauthorization: bearer fake-clerk-token\r\n"),
            "{sent}"
        );
        let body: serde_json::Value =
            serde_json::from_str(sent.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(body["name"], "Launch plan");
        assert_eq!(
            body["id"].as_str().map(str::len),
            Some(26),
            "a request id the relay takes"
        );
        assert_eq!(
            api.set_name("Launch plan"),
            Ok(false),
            "not the room's creator"
        );
        assert!(api.set_name("Launch plan").is_err(), "worth trying again");
    }

    #[test]
    fn the_relay_is_told_the_projects_name_once_and_again_when_it_changes() {
        use crate::room::tests::Asking;
        let d = tempfile::tempdir().unwrap();
        let room = Mutex::new(host_room(d.path()));
        let sous = FakeSous::default();
        let relay = Asking::default();
        // No name read: nothing goes.
        send_name(&room, &sous, &relay);
        assert!(relay.named.borrow().is_empty());
        *sous.name.borrow_mut() = Some("Launch plan".into());
        send_name(&room, &sous, &relay);
        send_name(&room, &sous, &relay);
        assert_eq!(*relay.named.borrow(), ["Launch plan"]);
        // Kept with the room, so the app's next launch doesn't send it again.
        let again = Mutex::new(crate::room::HostRoom::load(d.path(), "P").unwrap().unwrap());
        send_name(&again, &sous, &relay);
        assert_eq!(*relay.named.borrow(), ["Launch plan"]);
        // A failed send is tried again at the next poll.
        *sous.name.borrow_mut() = Some("Launch plan v2".into());
        let down = Asking {
            refuse_marks: true,
            ..Default::default()
        };
        send_name(&room, &sous, &down);
        send_name(&room, &sous, &relay);
        assert_eq!(*relay.named.borrow(), ["Launch plan", "Launch plan v2"]);
        // A room moved to another relay tells that relay too.
        let moved =
            room.lock()
                .unwrap()
                .room
                .moved_to("https://other.test", "r2", "org_1", "user_h", 0);
        let moved = Mutex::new(crate::room::HostRoom::new(d.path(), moved).unwrap());
        send_name(&moved, &sous, &relay);
        assert_eq!(
            *relay.named.borrow(),
            ["Launch plan", "Launch plan v2", "Launch plan v2"]
        );
        // A relay that refuses a name for good isn't asked again for it, only for a new one.
        let refusing = Asking {
            refuse_names: true,
            ..Default::default()
        };
        *sous.name.borrow_mut() = Some("Launch plan v3".into());
        send_name(&room, &sous, &refusing);
        send_name(&room, &sous, &refusing);
        assert_eq!(*refusing.named.borrow(), ["Launch plan v3"]);
        *sous.name.borrow_mut() = Some("Launch plan v4".into());
        send_name(&room, &sous, &refusing);
        assert_eq!(
            *refusing.named.borrow(),
            ["Launch plan v3", "Launch plan v4"]
        );
    }

    #[test]
    fn the_poll_reads_requests_to_join_and_tells_the_window_only_when_they_changed() {
        use crate::room::tests::{request, Asking};
        struct Down;
        impl Members for Down {
            fn list(&self) -> Result<Vec<Member>, String> {
                Ok(Vec::new())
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
                Err("down".into())
            }
            fn join_requests(&self) -> Result<Vec<crate::room::JoinRequest>, String> {
                Err("down".into())
            }
        }
        let d = tempfile::tempdir().unwrap();
        let room = Mutex::new(host_room(d.path()));
        let told = std::cell::Cell::new(0);
        let changed = || told.set(told.get() + 1);
        let relay = Asking {
            requests: vec![request("user_a")],
            ..Default::default()
        };
        poll_requests(&room, &relay, &changed);
        assert_eq!(told.get(), 1);
        assert_eq!(room.lock().unwrap().requests()[0].member, "user_a");
        poll_requests(&room, &relay, &changed);
        assert_eq!(told.get(), 1, "the same list again");
        // A failed read keeps what the host last saw.
        poll_requests(&room, &Down, &changed);
        assert_eq!(told.get(), 1);
        assert_eq!(room.lock().unwrap().requests().len(), 1);
        // It was counted: another failure now would be the second in a row.
        assert!(room.lock().unwrap().join_read_failed());
        poll_requests(&room, &Asking::default(), &changed);
        assert_eq!(told.get(), 2);
        assert!(room.lock().unwrap().requests().is_empty());
        // A read that went through starts the count again.
        assert!(!room.lock().unwrap().join_read_failed());
    }

    #[test]
    fn a_secret_link_is_kept_only_when_the_relay_made_a_reusable_one_of_the_role() {
        use crate::room::RoomRole::*;
        let ok = serde_json::json!({"id": "i1", "secret": "s1", "role": "viewer", "reusable": true, "created": 7});
        assert_eq!(
            link_answer(&ok, Viewer, None),
            Ok(("i1".into(), "s1".into(), 7, None))
        );
        // A relay from before reusable links makes a single-use invite instead.
        let old = serde_json::json!({"id": "i1", "secret": "s1", "role": "viewer", "expires": 9});
        assert_eq!(link_answer(&old, Viewer, None), Err(NO_LINKS.into()));
        assert!(link_answer(&ok, Owner, None).is_err());
    }

    #[test]
    fn a_secret_link_asked_to_run_out_keeps_the_relays_expiry_or_is_refused_without_one() {
        use crate::room::RoomRole::*;
        let day = 86_400_000;
        let lasting = serde_json::json!({"id": "i1", "secret": "s1", "role": "viewer", "reusable": true, "created": 7, "expires": 7 + day});
        assert_eq!(
            link_answer(&lasting, Viewer, Some(day)),
            Ok(("i1".into(), "s1".into(), 7, Some(7 + day)))
        );
        // A relay from before link lengths ignores `lasts` and makes one that never runs out.
        let ignored = serde_json::json!({"id": "i1", "secret": "s1", "role": "viewer", "reusable": true, "created": 7, "expires": null});
        assert_eq!(
            link_answer(&ignored, Viewer, Some(day)),
            Err(NO_LASTS.into())
        );
        // Or gives it the century-out expiry it gives every reusable link.
        let far = serde_json::json!({"id": "i1", "secret": "s1", "role": "viewer", "reusable": true, "created": 7, "expires": 7 + 100 * 365 * day});
        assert_eq!(link_answer(&far, Viewer, Some(day)), Err(NO_LASTS.into()));
        // Asked for no length, that far-off expiry still reads as never.
        assert_eq!(link_answer(&far, Viewer, None).unwrap().3, None);
    }

    #[test]
    fn a_secret_link_asked_to_stop_at_a_time_is_kept_only_when_it_stops_exactly_then() {
        use crate::room::RoomRole::*;
        let end = 1_000_000;
        let made = |expires: serde_json::Value| serde_json::json!({"id": "i1", "secret": "s1", "role": "viewer", "reusable": true, "created": 7, "expires": expires});
        assert_eq!(
            link_until_answer(&made(end.into()), Viewer, end),
            Ok(("i1".into(), "s1".into(), 7, Some(end)))
        );
        // A relay from before `until` makes one that never runs out. One a moment off is no better.
        for other in [serde_json::Value::Null, (end + 1).into(), (end - 1).into()] {
            assert_eq!(
                link_until_answer(&made(other.clone()), Viewer, end),
                Err(NO_LASTS.into()),
                "{other}"
            );
        }
        assert!(link_until_answer(&made(end.into()), Owner, end).is_err());
    }

    #[test]
    fn a_link_made_until_a_time_asks_the_relay_for_that_time_and_withdraws_any_other() {
        use crate::room::{Links, RoomRole};
        let end = 4_000_000_000_000u64;
        let made = |expires: serde_json::Value| {
            let link = serde_json::json!({"id": "0123456789abcdef", "secret": "s1", "role": "viewer", "reusable": true, "created": 7, "expires": expires});
            json_reply("201 Created", &link.to_string())
        };
        let replies = vec![
            made(end.into()),
            json_reply("409 Conflict", r#"{"error":"ended"}"#),
            // A relay from before `until`: a link that never runs out.
            made(serde_json::Value::Null),
            "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n".into(),
        ];
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let (tx, rx) = mpsc::channel();
        // one-shot: a test's stand-in relay, for one request per reply
        std::thread::spawn(move || {
            for reply in replies {
                let (mut tcp, _) = l.accept().unwrap();
                let _ = tx.send(read_whole(&mut tcp));
                let _ = std::io::Write::write_all(&mut tcp, reply.as_bytes());
            }
        });
        let token: Token = std::sync::Arc::new(|_| Ok("fake-clerk-token".into()));
        let api = Api::at(&base, "r1", token);
        let next = || {
            rx.recv_timeout(std::time::Duration::from_secs(5))
                .expect("a request")
        };
        assert_eq!(
            api.create_link_until(RoomRole::Viewer, end),
            Ok(Some(("0123456789abcdef".into(), "s1".into(), 7, Some(end))))
        );
        let asked = next();
        let (head, body) = asked.split_once("\r\n\r\n").unwrap();
        assert!(
            head.starts_with("POST /api/rooms/r1/invites HTTP"),
            "{head}"
        );
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(body).unwrap(),
            serde_json::json!({"role": "viewer", "reusable": true, "until": end})
        );
        assert_eq!(api.create_link_until(RoomRole::Viewer, end), Ok(None));
        next();
        assert_eq!(
            api.create_link_until(RoomRole::Viewer, end),
            Err(NO_LASTS.into())
        );
        next();
        let withdrawn = next();
        assert!(
            withdrawn.starts_with("DELETE /api/rooms/r1/invites/0123456789abcdef HTTP"),
            "{withdrawn}"
        );
    }

    #[test]
    fn only_a_relay_that_says_the_time_has_passed_means_there_is_no_link_to_make() {
        let refused = |status, body: &str| {
            until_reply(Err(ureq::Error::Status(
                status,
                ureq::Response::new(status, "Refused", body).unwrap(),
            )))
        };
        assert_eq!(refused(409, r#"{"error":"ended"}"#), Ok(None));
        // Any other refusal is an error, so the link is tried again, not dropped.
        for (status, body) in [
            (409, r#"{"error":"control_room"}"#),
            (409, "not json"),
            (400, r#"{"error":"ended"}"#),
            (400, r#"{"error":"bad_until"}"#),
            (503, "{}"),
        ] {
            assert!(refused(status, body).is_err(), "{status} {body}");
        }
        let made = ureq::Response::new(201, "Created", r#"{"id":"i1"}"#).unwrap();
        assert_eq!(
            until_reply(Ok(made)),
            Ok(Some(serde_json::json!({"id": "i1"})))
        );
    }

    #[test]
    fn an_invite_is_used_only_when_the_relay_made_the_role_asked_for() {
        use crate::room::RoomRole::*;
        let made = |v: serde_json::Value, role| invite_answer(&v, role);
        let ok = serde_json::json!({"id": "i1", "secret": "s1", "role": "viewer"});
        assert_eq!(made(ok, Viewer), Ok(("i1".into(), "s1".into())));
        // A relay from before roles makes Collaborator invites only.
        let old = serde_json::json!({"id": "i1", "secret": "s1"});
        assert!(made(old.clone(), Collaborator).is_ok());
        assert_eq!(
            made(old, Viewer),
            Err("Sharing can't make Viewer invites yet. Try Collaborator.".into())
        );
        for other in ["owner", "admin"] {
            let v = serde_json::json!({"id": "i1", "secret": "s1", "role": other});
            assert_eq!(
                made(v, Viewer),
                Err("Sharing made a different invite than asked. Try again.".into()),
                "{other}"
            );
        }
    }

    #[test]
    fn sharing_throttle_is_explained_without_raw_http_details() {
        for body in [
            r#"{"error":"rate_limited"}"#,
            "upstream HTTP 429 Too Many Requests",
        ] {
            let message = identity(ureq::Error::Status(
                429,
                ureq::Response::new(429, "Too Many Requests", body).unwrap(),
            ));
            assert_eq!(
                message,
                "Sharing is busy right now. Wait a minute, then try again."
            );
            assert!(!message.contains("429"));
            assert!(!message.contains("HTTP"));
            assert!(!message.contains("rate_limited"));
        }
    }

    #[test]
    fn a_room_that_fails_is_named_not_blamed_on_sign_in() {
        let answer = |head: &str| {
            identity(ureq::Error::Status(
                503,
                format!("HTTP/1.1 503 Service Unavailable\r\n{head}\r\n{{}}")
                    .parse::<ureq::Response>()
                    .unwrap(),
            ))
        };
        assert_eq!(
            answer("x-yoke-error: room_unavailable\r\n"),
            ROOM_UNAVAILABLE
        );
        assert_eq!(
            answer(""),
            "Yoke's sign-in service can't be reached right now. Try again in a minute."
        );
    }

    #[test]
    fn only_yokes_relays_and_the_configured_one_are_trusted() {
        let base = "http://127.0.0.1:8787";
        for (relay, ok) in [
            ("https://yoke.is", true),
            ("HTTPS://YOKE.IS/", true),
            ("https://relay-staging.yoke.is", true),
            ("http://127.0.0.1:8787/", true),
            ("https://yoke.is.evil.example", false),
            ("https://evil.example/yoke.is", false),
            ("https://evilyoke.is", false),
            ("http://yoke.is", false),
            ("http://127.0.0.1:9999", false),
        ] {
            assert_eq!(trusted(relay, base), ok, "{relay}");
        }
    }

    /// One whole HTTP request's request line.
    fn read_request(tcp: &mut std::net::TcpStream) -> String {
        let whole = read_whole(tcp);
        whole.lines().next().unwrap_or_default().to_string()
    }

    /// Read one whole HTTP request (headers and a `content-length` body), so the reply never
    /// races a body still on its way.
    pub(crate) fn read_whole(tcp: &mut std::net::TcpStream) -> String {
        let mut got = Vec::new();
        let mut buf = [0; 1024];
        loop {
            let n = std::io::Read::read(tcp, &mut buf).unwrap_or(0);
            got.extend_from_slice(&buf[..n]);
            let text = String::from_utf8_lossy(&got).to_string();
            if let Some((head, body)) = text.split_once("\r\n\r\n") {
                let len = head
                    .lines()
                    .find_map(|l| {
                        let (k, v) = l.split_once(':')?;
                        k.eq_ignore_ascii_case("content-length")
                            .then(|| v.trim().parse::<usize>().ok())?
                    })
                    .unwrap_or(0);
                if body.len() >= len {
                    return text;
                }
            }
            if n == 0 {
                return text;
            }
        }
    }

    /// An HTTP stand-in that answers one request per entry of `replies`, in order; yields each
    /// request line it got.
    fn reply_each(replies: Vec<String>) -> (String, mpsc::Receiver<String>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for reply in replies {
                let (mut tcp, _) = l.accept().unwrap();
                let _ = tx.send(read_request(&mut tcp));
                let _ = std::io::Write::write_all(&mut tcp, reply.as_bytes());
            }
        });
        (base, rx)
    }

    #[test]
    fn a_room_made_without_project_access_is_deleted_again() {
        let room = "0123456789abcdef0123456789abcdef";
        for (body, error) in [
            (
                format!(r#"{{"room":"{room}","org":"org_owner"}}"#),
                "needs updating",
            ),
            (
                format!(r#"{{"room":"{room}","org":"org_other","guest_scope":"project"}}"#),
                "different project access",
            ),
        ] {
            let (base, rx) = reply_each(vec![
                json_reply("201 Created", &body),
                json_reply("200 OK", "{}"),
            ]);
            let token: Token = std::sync::Arc::new(|_| Ok("fake-clerk-token".into()));
            let got = create_project(&base, &token, "org_owner").unwrap_err();
            assert!(got.contains(error), "{got}");
            assert_eq!(rx.recv().unwrap(), "POST /api/rooms HTTP/1.1");
            assert_eq!(
                rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap(),
                format!("DELETE /api/rooms/{room} HTTP/1.1"),
                "the room it can't use doesn't keep a quota slot"
            );
        }
    }

    /// A one-request HTTP stand-in that answers with `reply`; yields the request line it got.
    fn reply_once(reply: String) -> (String, mpsc::Receiver<String>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let (mut tcp, _) = l.accept().unwrap();
            let _ = tx.send(read_request(&mut tcp));
            let _ = std::io::Write::write_all(&mut tcp, reply.as_bytes());
        });
        (base, rx)
    }

    pub(crate) fn json_reply(status: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    #[test]
    fn a_refused_upgrade_says_the_relays_error_code() {
        let refused = |reply: String| {
            let (base, _rx) = reply_once(reply);
            let url = format!(
                "{}/api/rooms/{}/ws",
                base.replace("http", "ws"),
                "a".repeat(32)
            );
            connect(&url).err().unwrap()
        };
        assert_eq!(
            refused(json_reply(
                "503 Service Unavailable",
                r#"{"error":"room_unavailable"}"#
            )),
            "HTTP error: 503 Service Unavailable (room_unavailable)"
        );
        // The body sent after the headers, apart: the client never reads it, so the header names the code.
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!(
            "ws://{}/api/rooms/{}/ws",
            l.local_addr().unwrap(),
            "a".repeat(32)
        );
        std::thread::spawn(move || {
            let (mut tcp, _) = l.accept().unwrap();
            read_request(&mut tcp);
            let body = r#"{"error":"room_unavailable"}"#;
            let head = format!("HTTP/1.1 503 Service Unavailable\r\nx-yoke-error: room_unavailable\r\ncontent-length: {}\r\n\r\n", body.len());
            let _ = std::io::Write::write_all(&mut tcp, head.as_bytes());
            std::thread::sleep(Duration::from_millis(300));
            let _ = std::io::Write::write_all(&mut tcp, body.as_bytes());
        });
        assert_eq!(
            connect(&url).err().unwrap(),
            "HTTP error: 503 Service Unavailable (room_unavailable)"
        );
        // A body that isn't the relay's, or a code that isn't a plain name, adds nothing.
        for body in ["<html>Bad gateway</html>", r#"{"error":"Bearer abc.def"}"#] {
            assert_eq!(
                refused(json_reply("502 Bad Gateway", body)),
                "HTTP error: 502 Bad Gateway"
            );
        }
    }

    #[test]
    fn an_invite_email_counts_as_sent_only_when_the_relay_says_it_sent_it() {
        let room = |base: &str| crate::room::new_room("p", base, "r1", "org_1", 0);
        for (reply, sent) in [
            (json_reply("200 OK", r#"{"sent":true}"#), true),
            (
                json_reply(
                    "503 Service Unavailable",
                    r#"{"error":"email_unavailable"}"#,
                ),
                false,
            ),
            (
                json_reply("502 Bad Gateway", r#"{"error":"email_failed"}"#),
                false,
            ),
            (
                json_reply("429 Too Many Requests", r#"{"error":"rate_limited"}"#),
                false,
            ),
            (
                json_reply("404 Not Found", r#"{"error":"not_found"}"#),
                false,
            ),
            (json_reply("200 OK", r#"{}"#), false),
        ] {
            let (base, rx) = reply_once(reply.clone());
            let api = Api::with_token(&room(&base), tokens());
            assert_eq!(
                api.email_invite("ada@example.com", KEYLESS, "Site"),
                sent,
                "{reply}"
            );
            assert_eq!(
                rx.recv().unwrap(),
                "POST /api/rooms/r1/invite-email HTTP/1.1"
            );
        }
        let no_sign_in: Token = std::sync::Arc::new(|_| Err("signed out".into()));
        assert!(!Api::with_token(&room("http://127.0.0.1:9"), no_sign_in)
            .email_invite("a@b.co", KEYLESS, "p"));
    }

    const KEYLESS: &str = "https://yoke.is/join/r1#i=b&w=t&r=viewer&n=Site";

    #[test]
    fn a_link_with_the_room_key_is_never_handed_to_the_relay() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        l.set_nonblocking(true).unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let api = Api::with_token(
            &crate::room::new_room("p", &base, "r1", "org_1", 0),
            tokens(),
        );
        for keyed in [
            KEYLESS.replace('#', "#k=K&"),
            format!("{KEYLESS}&k=K"),
            format!("{KEYLESS}&k="),
            format!("{KEYLESS}&K"),
            format!("{KEYLESS}&key=K"),
            KEYLESS.replace('#', ""),
        ] {
            assert!(
                !api.email_invite("ada@example.com", &keyed, "Site"),
                "{keyed}"
            );
            // Nobody called: there is no connection to take.
            assert!(l.accept().is_err(), "{keyed}");
        }
    }

    #[test]
    fn the_stand_in_reads_a_whole_post_before_it_answers() {
        // A body the first read can't hold: replying and closing with it unread resets the
        // connection on macOS, and the client then fails to read the reply.
        let (base, rx) = reply_once(json_reply("200 OK", r#"{"ok":true}"#));
        let reply: serde_json::Value = agent()
            .post(&format!("{base}/api/rooms"))
            .send_string(&"x".repeat(256 * 1024))
            .unwrap()
            .into_json()
            .unwrap();
        assert_eq!(reply["ok"], true);
        assert_eq!(rx.recv().unwrap(), "POST /api/rooms HTTP/1.1");
    }

    #[test]
    fn sharing_without_a_team_makes_the_person_owner_of_their_own() {
        let room = "0123456789abcdef0123456789abcdef";
        let made = format!(r#"{{"room":"{room}","org":"org_mine","guest_scope":"project"}}"#);
        let token: Token = std::sync::Arc::new(|_| Ok("fake-clerk-token".into()));
        // No organization at sign-in: the relay's own-org answer, then the room under it.
        let (base, rx) = reply_each(vec![
            json_reply("200 OK", r#"{"org":"org_mine","name":"Yoke project"}"#),
            json_reply("201 Created", &made),
        ]);
        let got = share_project(&base, &token, None).unwrap();
        assert_eq!(got, (room.to_string(), "org_mine".to_string()));
        assert_eq!(rx.recv().unwrap(), "POST /api/orgs/own HTTP/1.1");
        assert_eq!(rx.recv().unwrap(), "POST /api/rooms HTTP/1.1");
        // Signed in to a team they've since left: their own team instead, never "ask the owner".
        let (base, rx) = reply_each(vec![
            json_reply("403 Forbidden", r#"{"error":"not_member"}"#),
            json_reply("200 OK", r#"{"org":"org_mine","name":null}"#),
            json_reply("201 Created", &made),
        ]);
        let got = share_project(&base, &token, Some("org_gone")).unwrap();
        assert_eq!(got.1, "org_mine");
        assert_eq!(rx.recv().unwrap(), "POST /api/rooms HTTP/1.1");
        assert_eq!(rx.recv().unwrap(), "POST /api/orgs/own HTTP/1.1");
        // A relay from before the own-team route asks to be updated; one that can't make a team says so.
        for (reply, said) in [
            (json_reply("404 Not Found", "{}"), "needs updating"),
            (
                json_reply("403 Forbidden", r#"{"error":"org_refused"}"#),
                "couldn't set up sharing for your account",
            ),
            (
                json_reply("503 Service Unavailable", "{}"),
                "can't be reached",
            ),
        ] {
            let (base, _) = reply_each(vec![reply]);
            let got = share_project(&base, &token, None).unwrap_err();
            assert!(got.contains(said), "{got}");
        }
        // Any other refusal is said as it is, with no new team made.
        let (base, rx) = reply_each(vec![json_reply("429 Too Many Requests", "{}")]);
        assert_eq!(
            share_project(&base, &token, Some("org_1")).unwrap_err(),
            SHARING_THROTTLED
        );
        assert_eq!(rx.recv().unwrap(), "POST /api/rooms HTTP/1.1");
    }

    #[test]
    fn project_rooms_keep_the_owner_organization_and_require_project_guest_scope() {
        for (body, ok) in [
            (
                r#"{"room":"abc","org":"org_owner","guest_scope":"project"}"#,
                true,
            ),
            (
                r#"{"room":"abc","org":"org_other","guest_scope":"project"}"#,
                false,
            ),
            (r#"{"room":"abc","org":"org_owner"}"#, false),
        ] {
            let (base, _) = reply_once(json_reply("201 Created", body));
            let token: Token = std::sync::Arc::new(|_| Ok("fake-clerk-token".into()));
            assert_eq!(create_project(&base, &token, "org_owner").is_ok(), ok);
        }
    }

    #[test]
    fn answers_on_a_healthy_relay_of_a_supported_protocol() {
        let (base, rx) = reply_once(json_reply(
            "200 OK",
            r#"{"service":"yoke-relay","protocol":2}"#,
        ));
        assert!(answers(&base));
        assert_eq!(rx.recv().unwrap(), "GET /api/health HTTP/1.1");
    }

    #[test]
    fn a_trailing_slash_on_the_base_still_finds_the_health_path() {
        let (base, rx) = reply_once(json_reply(
            "200 OK",
            r#"{"service":"yoke-relay","protocol":2}"#,
        ));
        assert!(answers(&format!("{base}/")));
        assert_eq!(rx.recv().unwrap(), "GET /api/health HTTP/1.1");
    }

    #[test]
    fn error_statuses_are_unavailable() {
        for status in [
            "201 Created",
            "204 No Content",
            "404 Not Found",
            "401 Unauthorized",
            "500 Internal Server Error",
        ] {
            let (base, _rx) = reply_once(json_reply(
                status,
                r#"{"service":"yoke-relay","protocol":2}"#,
            ));
            assert!(!answers(&base), "{status}");
        }
    }

    #[test]
    fn a_wrong_body_is_unavailable() {
        for body in [
            "",
            "<html>ok</html>",
            "{}",
            r#"{"error":"not_found"}"#,
            r#"{"service":"yoke-relay"}"#,
            r#"{"service":"yoke-relay","protocol":"2"}"#,
            r#"{"service":"something-else","protocol":2}"#,
            r#"{"protocol":2}"#,
        ] {
            let (base, _rx) = reply_once(json_reply("200 OK", body));
            assert!(!answers(&base), "{body:?}");
        }
    }

    #[test]
    fn a_relay_of_the_protocol_before_sign_in_is_unavailable() {
        // Protocol 1 took a host token; this app signs in with Clerk (protocol 2).
        let (base, _rx) = reply_once(json_reply(
            "200 OK",
            r#"{"service":"yoke-relay","protocol":1}"#,
        ));
        assert!(!answers(&base));
    }

    #[test]
    fn an_unsupported_protocol_is_unavailable() {
        let (base, _rx) = reply_once(json_reply(
            "200 OK",
            r#"{"service":"yoke-relay","protocol":99}"#,
        ));
        assert!(!answers(&base));
    }

    #[test]
    fn a_redirect_is_unavailable_even_to_a_healthy_relay() {
        let (healthy_base, _h) = reply_once(json_reply(
            "200 OK",
            r#"{"service":"yoke-relay","protocol":2}"#,
        ));
        let (base, _rx) = reply_once(format!(
            "HTTP/1.1 302 Found\r\nlocation: {healthy_base}/api/health\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
        ));
        assert!(!answers(&base));
    }

    #[test]
    fn a_relay_that_never_replies_is_unavailable() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let (release, held) = mpsc::channel::<()>();
        std::thread::spawn(move || {
            let (_tcp, _) = l.accept().unwrap();
            let _ = held.recv();
        });
        let (done, answered) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = done.send(healthy(&base, Duration::from_millis(300)));
        });
        assert_eq!(
            answered.recv_timeout(Duration::from_secs(10)),
            Ok(false),
            "the probe gives up on its own timeout"
        );
        drop(release);
    }

    #[test]
    fn nothing_listening_or_no_such_name_is_unavailable() {
        // No port a test is given is as low as 9.
        assert!(!answers("http://127.0.0.1:9"), "nothing listening");
        assert!(
            !answers("http://relay.invalid"),
            "a name that doesn't resolve"
        );
    }

    /// A token source that hands out `host-1`, `host-2`, ... one per call.
    fn tokens() -> Token {
        let n = std::sync::atomic::AtomicUsize::new(0);
        std::sync::Arc::new(move |_| Ok(format!("host-{}", n.fetch_add(1, Ordering::SeqCst) + 1)))
    }

    /// A relay stand-in on a local socket: checks the auth frame, then plays `frames`.
    fn serve(
        l: &TcpListener,
        expect_token: &str,
        expect_since: u64,
        frames: &[Frame],
        acks_wanted: usize,
    ) -> Vec<Frame> {
        let (tcp, _) = l.accept().unwrap();
        let mut ws = tungstenite::accept(tcp).unwrap();
        let auth: serde_json::Value =
            serde_json::from_str(ws.read().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(
            (
                auth["type"].as_str(),
                auth["token"].as_str(),
                auth["since"].as_u64()
            ),
            (Some("auth"), Some(expect_token), Some(expect_since))
        );
        let hello = serde_json::json!({"v": 1, "type": "hello", "member": "host", "role": "host", "admitted": true, "seq": 99, "libraryUnicast": true});
        ws.send(Message::text(hello.to_string())).unwrap();
        // In one burst: the host has them all once it has the first.
        for f in frames {
            ws.write(Message::text(serde_json::to_string(f).unwrap()))
                .unwrap();
        }
        ws.flush().unwrap();
        // An ack that never comes fails the test instead of hanging it.
        ws.get_ref()
            .set_read_timeout(Some(Duration::from_secs(1)))
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(120);
        let mut got = Vec::new();
        while got.iter().filter(|f: &&Frame| f.kind == "ack").count() < acks_wanted {
            match ws.read() {
                Ok(Message::Text(t)) => got.push(serde_json::from_str(&t).unwrap()),
                Ok(_) => {}
                Err(tungstenite::Error::Io(e))
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) && Instant::now() < deadline => {}
                Err(e) => panic!("{acks_wanted} acks wanted, got {got:?}: {e}"),
            }
            assert!(
                Instant::now() < deadline,
                "{acks_wanted} acks wanted, got {got:?}"
            );
        }
        got
    }

    #[test]
    fn a_stream_change_refused_as_late_says_a_newer_one_got_there_first() {
        let refused = |status: u16, body: &str| {
            stream_error(ureq::Error::Status(
                status,
                ureq::Response::new(status, "x", body).unwrap(),
            ))
        };
        assert_eq!(
            refused(409, r#"{"error":"late_change"}"#),
            "A newer change to this live stream got there first. Try again."
        );
        assert_eq!(
            refused(409, r#"{"error":"something_else"}"#),
            "Yoke couldn't reach the live stream service."
        );
    }

    #[test]
    #[allow(clippy::result_large_err)] // `gone` takes ureq's own result type
    fn only_the_relays_own_404_codes_mean_gone() {
        let r = |status: u16, body: &str| {
            Err(ureq::Error::Status(
                status,
                ureq::Response::new(status, "x", body).unwrap(),
            ))
        };
        assert_eq!(
            gone(r(404, r#"{"error":"no_member"}"#), &["no_member"]),
            Ok(true)
        );
        assert!(
            gone(r(404, "<html>Not Found</html>"), &["no_member"]).is_err(),
            "a proxy's 404"
        );
        assert!(
            gone(r(404, r#"{"error":"not_found"}"#), &["no_member"]).is_err(),
            "a wrong path"
        );
        assert!(gone(r(500, "{}"), &["no_member"]).is_err());
        // Identity problems read as sign-in messages, not a bare status.
        let said = |status, body| gone(r(status, body), &["no_member"]).unwrap_err();
        assert_eq!(said(403, r#"{"error":"not_member"}"#), NOT_MEMBER);
        assert!(!NOT_MEMBER.contains("team") && !NOT_MEMBER.contains("organization"));
        // Codes and statuses the app has no words for go to the log, not the screen.
        assert_eq!(said(403, r#"{"error":"something_new"}"#), SHARING_FAILED);
        assert_eq!(said(500, "{}"), SHARING_FAILED);
        assert_eq!(
            gone(r(404, r#"{"error":"not_found"}"#), &["no_member"]),
            Err(SHARING_FAILED.into())
        );
        assert!(said(403, r#"{"error":"host_only"}"#).contains("shared this project"));
        assert_eq!(said(401, "{}"), SIGN_IN_REFUSED);
        assert!(said(503, "{}").contains("sign-in service"));
        assert_eq!(
            gone(
                Ok(ureq::Response::new(204, "No Content", "").unwrap()),
                &["no_member"]
            ),
            Ok(false)
        );
    }

    #[test]
    #[allow(clippy::result_large_err)] // `recorded` takes ureq's own result type
    fn a_remove_counts_as_recorded_only_when_the_relay_says_so() {
        let r = |status: u16, body: &str| {
            Err(ureq::Error::Status(
                status,
                ureq::Response::new(status, "x", body).unwrap(),
            ))
        };
        let removed = Ok(ureq::Response::new(204, "No Content", "").unwrap());
        assert_eq!(recorded(removed), Ok(true));
        let left = r#"{"error":"no_member","removed":true}"#;
        assert_eq!(recorded(r(404, left)), Ok(true), "they had left; recorded");
        let older = r#"{"error":"no_member"}"#;
        assert_eq!(recorded(r(404, older)), Ok(false), "an older relay");
        assert_eq!(recorded(r(404, r#"{"error":"no_room"}"#)), Ok(true));
        assert_eq!(
            recorded(r(404, "<html>Not Found</html>")),
            Err(SHARING_FAILED.into())
        );
        assert_eq!(recorded(r(500, "{}")), Err(SHARING_FAILED.into()));
    }

    #[test]
    fn a_pong_confirms_only_the_frames_sent_before_its_ping() {
        let f = |k: &str| Frame {
            v: 1,
            kind: k.into(),
            ..Frame::default()
        };
        let kinds = |q: &VecDeque<Frame>| q.iter().map(|f| f.kind.clone()).collect::<Vec<_>>();
        let mut o = Outgoing::default();
        o.queue.extend([f("a"), f("b"), f("c")]);
        o.sent();
        assert!(o.ping());
        o.sent();
        assert!(!o.ping(), "one ping in flight");
        o.pong();
        assert_eq!(kinds(&o.sent), ["b"]);
        // A late, unasked-for pong confirms nothing.
        o.pong();
        assert_eq!(kinds(&o.sent), ["b"]);
        o.reconnect();
        assert_eq!(kinds(&o.queue), ["b", "c"]);
        assert!(o.ping(), "a new connection may ping");
    }

    #[test]
    fn library_parts_wait_for_every_other_frame_also_on_a_new_connection() {
        let f = |body: &str| Frame {
            body: Some(body.into()),
            ..Frame::default()
        };
        let mut o = Outgoing::default();
        let send = |o: &mut Outgoing| {
            let body = o.next().and_then(|f| f.body.clone());
            o.sent();
            body.unwrap_or_default()
        };
        o.add([f("lib-1"), f("chat 1"), f("lib-2"), f("lib-3")]);
        assert_eq!([send(&mut o), send(&mut o)], ["chat 1", "lib-1"]);
        o.add([f("chat 2")]);
        assert_eq!([send(&mut o), send(&mut o)], ["chat 2", "lib-2"]);
        // None of it confirmed: it all goes again, chat first.
        o.reconnect();
        let again: Vec<_> = (0..5).map(|_| send(&mut o)).collect();
        assert_eq!(again, ["chat 1", "chat 2", "lib-1", "lib-2", "lib-3"]);
        assert!(o.next().is_none());
    }

    /// Serves one connection that the relay closes with `code`, then watches for longer than
    /// the first backoff: whether the host connected again.
    fn closed_once(
        h: crate::room::HostRoom,
        code: u16,
        reason: &str,
    ) -> (bool, Mutex<crate::room::HostRoom>) {
        let sous = FakeSous::default();
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut room = h.room.clone();
        room.relay = format!("http://{}", l.local_addr().unwrap());
        let url = socket_url(&room);
        let room = Mutex::new(h);
        let (_tx, rx) = mpsc::channel();
        let (stop, online) = (AtomicBool::new(false), AtomicBool::new(false));
        let reconnected = std::thread::scope(|s| {
            let relay = s.spawn(|| {
                let (tcp, _) = l.accept().unwrap();
                let mut ws = tungstenite::accept(tcp).unwrap();
                ws.read().unwrap();
                ws.close(Some(tungstenite::protocol::CloseFrame {
                    code: code.into(),
                    reason: reason.into(),
                }))
                .unwrap();
                while ws.read().is_ok() {}
                l.set_nonblocking(true).unwrap();
                let until = Instant::now() + Duration::from_millis(2500);
                while Instant::now() < until {
                    if l.accept().is_ok() {
                        stop.store(true, Ordering::Relaxed);
                        return true;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                stop.store(true, Ordering::Relaxed);
                false
            });
            run(
                &room,
                &sous,
                None,
                &sam(),
                &tokens(),
                &url,
                &rx,
                &stop,
                &online,
                &|| {},
            );
            relay.join().unwrap()
        });
        (reconnected, room)
    }

    #[test]
    fn a_deleted_room_is_forgotten_and_never_reconnected() {
        let d = tempfile::tempdir().unwrap();
        let h = host_room(d.path());
        let saved = crate::room::path(d.path(), &h.room.project);
        assert!(saved.exists());
        let (reconnected, room) = closed_once(h, CLOSE_DELETED, "room deleted");
        assert!(!reconnected, "a deleted room was reconnected");
        assert!(room.lock().unwrap().is_closed());
        assert!(!saved.exists(), "its record and key are forgotten");
    }

    #[test]
    fn a_host_out_of_the_rooms_organization_stops_reconnecting_and_keeps_the_room() {
        let d = tempfile::tempdir().unwrap();
        let h = host_room(d.path());
        let saved = crate::room::path(d.path(), &h.room.project);
        let (reconnected, room) = closed_once(h, 4004, "not a member");
        assert!(
            !reconnected,
            "a host out of the organization was reconnected"
        );
        let h = room.lock().unwrap();
        assert!(h.is_cut_off() && !h.is_closed());
        assert!(
            saved.exists(),
            "rejoining the organization can open it again"
        );
    }

    #[test]
    fn frames_wait_for_a_connection_the_relay_accepted() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let h = host_room(d.path());
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut room = h.room.clone();
        room.relay = format!("http://{}", l.local_addr().unwrap());
        let url = socket_url(&room);
        let room = Mutex::new(h);
        let (tx, rx) = mpsc::channel();
        tx.send(Frame {
            v: 1,
            kind: "ack".into(),
            body: Some("queued".into()),
            ..Frame::default()
        })
        .unwrap();
        let (stop, online) = (AtomicBool::new(false), AtomicBool::new(false));
        let got = std::thread::scope(|s| {
            let relay = s.spawn(|| {
                // The first socket is dropped before any hello: nothing may be sent on it.
                let (tcp, _) = l.accept().unwrap();
                let mut ws = tungstenite::accept(tcp).unwrap();
                ws.read().unwrap();
                drop(ws);
                let got = serve(&l, "host-2", 0, &[], 1);
                stop.store(true, Ordering::Relaxed);
                got
            });
            run(
                &room,
                &sous,
                None,
                &sam(),
                &tokens(),
                &url,
                &rx,
                &stop,
                &online,
                &|| {},
            );
            relay.join().unwrap()
        });
        assert!(got
            .iter()
            .any(|f| f.kind == "ack" && f.body.as_deref() == Some("queued")));
    }

    #[test]
    fn only_a_clerk_user_id_goes_into_a_member_route() {
        assert_eq!(member_segment("user_2abcXYZ_9"), Ok("user_2abcXYZ_9"));
        for bad in [
            "..",
            "../../../account",
            "user_",
            "user_a/../b",
            "user_a?x",
            "m1",
            "user_a%2F",
        ] {
            assert!(member_segment(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn an_owners_ask_sent_while_the_host_was_away_is_refused_and_a_live_one_is_done() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        let owner = crate::room::tests::FakeMembers(vec![
            Member {
                id: "m1".into(),
                name: "Sam".into(),
                role: crate::room::RoomRole::Owner,
                admitted: true,
                ..Default::default()
            },
            Member {
                id: "m2".into(),
                name: "Kim".into(),
                ..Default::default()
            },
        ]);
        h.refresh(&owner).unwrap();
        h.admit("m1", &sous, &owner).1.unwrap();
        let reply = crate::seal::RoomKey::random().encode();
        let ask = |seq, id: &str| {
            let body = serde_json::json!({"ask": {"do": "remove", "member": "m2"}, "reply": reply});
            send(&h, seq, "m1", id, body)
        };
        // The stand-in's hello says the room is at 99: seq 5 waited in the backlog, 100 is live.
        let frames = [ask(5, "a1"), ask(100, "a2")];
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut room = h.room.clone();
        room.relay = format!("http://{}", l.local_addr().unwrap());
        let url = socket_url(&room);
        let room = Mutex::new(h);
        let (_tx, rx) = mpsc::channel();
        let (stop, online) = (AtomicBool::new(false), AtomicBool::new(false));
        let got = std::thread::scope(|s| {
            let relay = s.spawn(|| {
                let got = serve(&l, "host-1", 0, &frames, 2);
                stop.store(true, Ordering::Relaxed);
                got
            });
            run(
                &room,
                &sous,
                None,
                &owner,
                &tokens(),
                &url,
                &rx,
                &stop,
                &online,
                &|| {},
            );
            relay.join().unwrap()
        });
        let h = room.lock().unwrap();
        let said = acks(&h, &got);
        assert_eq!(
            said[0],
            Ack::Refused {
                error: crate::room::ASK_MISSED.into()
            }
        );
        assert!(matches!(said[1], Ack::Answered { .. }));
        assert_eq!(h.room.revoked, ["m2"]);
    }

    #[test]
    fn someone_whose_new_ask_waits_for_admit_again_shows_at_once() {
        use crate::room::tests::{key_ask, link_token, linked_room};
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = linked_room(d.path());
        h.admit("m1", &sous, &sam()).1.unwrap();
        let token = link_token(&mut h);
        // The ask has no answer before Admit; the message after it does, which ends the stand-in.
        let frames = [
            key_ask(&h, 1, "m1", &token).1,
            send(&h, 2, "m1", "c1", serde_json::json!({"text": "hi"})),
        ];
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut room = h.room.clone();
        room.relay = format!("http://{}", l.local_addr().unwrap());
        let url = socket_url(&room);
        let room = Mutex::new(h);
        let (_tx, rx) = mpsc::channel();
        let (stop, online) = (AtomicBool::new(false), AtomicBool::new(false));
        let seen = Mutex::new(Vec::new());
        std::thread::scope(|s| {
            s.spawn(|| {
                serve(&l, "host-1", 0, &frames, 1);
                stop.store(true, Ordering::Relaxed);
            });
            run(
                &room,
                &sous,
                None,
                &sam(),
                &tokens(),
                &url,
                &rx,
                &stop,
                &online,
                &|| {
                    let h = room.lock().unwrap();
                    seen.lock()
                        .unwrap()
                        .push((h.room.last_seq, h.room.members[0].admitted));
                },
            );
        });
        let seen = seen.into_inner().unwrap();
        assert!(seen.contains(&(1, false)), "{seen:?}");
    }

    #[test]
    fn the_window_is_told_when_a_queued_new_agent_starts() {
        let d = tempfile::tempdir().unwrap();
        // Its start never answers, so nothing goes to the room when it begins.
        let sous = FakeSous::default();
        *sous.later.borrow_mut() = Some(Vec::new());
        let owner = crate::room::tests::FakeMembers(vec![Member {
            id: "m1".into(),
            name: "Nadia".into(),
            role: crate::room::RoomRole::Owner,
            admitted: true,
            ..Default::default()
        }]);
        let mut h = host_room(d.path());
        h.admit("m1", &sous, &owner).1.unwrap();
        let approved = crate::audit::Approval::ApprovedBy {
            name: "Omar".into(),
        };
        let queued = serde_json::json!({
            "member": "m1", "id": "a1", "text": "Add a Claude agent called finch", "logged": true,
            "hire": {"name": "finch", "backend": "claude", "reply": crate::seal::RoomKey::random().encode()},
            "approved": approved,
        });
        h.room.held.push(serde_json::from_value(queued).unwrap());
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut room = h.room.clone();
        room.relay = format!("http://{}", l.local_addr().unwrap());
        let url = socket_url(&room);
        let room = Mutex::new(h);
        let (_tx, rx) = mpsc::channel();
        let (stop, online) = (AtomicBool::new(false), AtomicBool::new(false));
        let told = AtomicBool::new(false);
        let changed = || {
            let h = room.lock().unwrap();
            let start = h.room.held[0].hire.as_ref().unwrap().start.clone();
            // Not the last call, made as the connection ends.
            let live = !stop.load(Ordering::Relaxed);
            if live && start == Some(crate::room::HireStart::Starting) {
                told.store(true, Ordering::Relaxed);
                stop.store(true, Ordering::Relaxed);
            }
        };
        std::thread::scope(|s| {
            s.spawn(|| {
                let (tcp, _) = l.accept().unwrap();
                let mut ws = tungstenite::accept(tcp).unwrap();
                ws.read().unwrap();
                let hello = r#"{"v":1,"type":"hello","member":"host","role":"host","admitted":true,"seq":99}"#;
                ws.send(Message::text(hello)).unwrap();
                // Longer than a round of the room's polling: untold by then, it never will be.
                let until = Instant::now() + 3 * TICK;
                while Instant::now() < until && !stop.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_millis(20));
                }
                stop.store(true, Ordering::Relaxed);
            });
            run(
                &room,
                &sous,
                None,
                &owner,
                &tokens(),
                &url,
                &rx,
                &stop,
                &online,
                &changed,
            );
        });
        assert!(told.load(Ordering::Relaxed));
        assert_eq!(sous.hired.borrow().len(), 1);
    }

    #[test]
    fn a_waiting_guest_let_in_by_the_hosts_link_hears_their_message_went() {
        use crate::room::tests::FakeLinks;
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let relay = FakeLinks::default();
        let mut h = host_room(d.path());
        let (link, _) = h.link(crate::room::RoomRole::Collaborator, &relay).unwrap();
        let member = |seq: u64, admitted: bool| {
            serde_json::from_value::<Frame>(serde_json::json!({
                "v": 1, "seq": seq, "from": crate::room::RELAY, "type": "member", "body": "",
                "member": "m1", "name": "Ada", "role": "collaborator", "admitted": admitted,
                "invite": link.id,
            }))
            .unwrap()
        };
        // Waiting for Admit when they send; then the relay lets them in by the live link.
        let frames = [
            member(100, false),
            send(&h, 101, "m1", "c1", serde_json::json!({"text": "hi"})),
            member(102, true),
        ];
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut room = h.room.clone();
        room.relay = format!("http://{}", l.local_addr().unwrap());
        let url = socket_url(&room);
        let room = Mutex::new(h);
        let (_tx, rx) = mpsc::channel();
        let (stop, online) = (AtomicBool::new(false), AtomicBool::new(false));
        let got = std::thread::scope(|s| {
            let served = s.spawn(|| {
                // Stopped even when the stand-in fails, so the host loop ends too.
                let got = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    serve(&l, "host-1", 0, &frames, 2)
                }));
                stop.store(true, Ordering::Relaxed);
                got
            });
            run(
                &room,
                &sous,
                None,
                &relay,
                &tokens(),
                &url,
                &rx,
                &stop,
                &online,
                &|| {},
            );
            served
                .join()
                .unwrap()
                .unwrap_or_else(|e| std::panic::resume_unwind(e))
        });
        let h = room.lock().unwrap();
        assert_eq!(
            acks(&h, &got),
            [
                Ack::Waiting,
                Ack::Sent {
                    message: sous.ids.borrow()[0].clone()
                }
            ]
        );
    }

    #[test]
    fn a_chat_message_is_answered_while_a_big_library_item_is_going_out() {
        use crate::library::{Kind, Library, NewItem};
        use crate::library_room::{is_library, Ask};
        use base64::{engine::general_purpose::STANDARD, Engine};
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        h.admit("m1", &sous, &sam()).1.unwrap();
        // It goes out in 27 parts.
        let new = NewItem {
            kind: Some(Kind::File),
            mime: "application/octet-stream".into(),
            data: Some(STANDARD.encode(vec![7; 3_200_000])),
            ..NewItem::default()
        };
        let lib = Library::of(d.path(), "P").unwrap();
        let item = lib.add(new, "DROdio", 1).unwrap().id;
        let open = library_ask(&h, "m1", &Ask::Get { item });
        let chat = send(&h, 100, "m1", "c1", serde_json::json!({"text": "hi"}));
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut room = h.room.clone();
        room.relay = format!("http://{}", l.local_addr().unwrap());
        let url = socket_url(&room);
        let room = Mutex::new(h);
        let (_tx, rx) = mpsc::channel();
        let (stop, online) = (AtomicBool::new(false), AtomicBool::new(false));
        let got = std::thread::scope(|s| {
            let relay = s.spawn(|| {
                let got = serve(&l, "host-1", 0, &[open, chat], 1);
                stop.store(true, Ordering::Relaxed);
                got
            });
            run(
                &room,
                &sous,
                None,
                &sam(),
                &tokens(),
                &url,
                &rx,
                &stop,
                &online,
                &|| {},
            );
            relay.join().unwrap()
        });
        let parts = got
            .iter()
            .filter(|f| f.body.as_deref().is_some_and(is_library))
            .count();
        assert!(
            (1..10).contains(&parts),
            "{parts} parts went out before the chat message was answered"
        );
    }

    #[test]
    fn an_owner_who_asks_for_the_agents_pictures_is_answered_once_they_are_read() {
        use crate::room::RoomRole;
        let d = tempfile::tempdir().unwrap();
        let mut owner = sam();
        owner.0[0].role = RoomRole::Owner;
        let mut h = host_room(d.path());
        h.admit("m1", &FakeSous::default(), &owner).1.unwrap();
        let agents =
            serde_json::json!({"agents": [{"name": "atlas", "role": "eng", "state": "busy"}]});
        h.snapshot("agents", &agents).unwrap();
        let have = Default::default();
        let ask = library_ask(&h, "m1", &crate::library_room::Ask::Pictures { have });
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut room = h.room.clone();
        room.relay = format!("http://{}", l.local_addr().unwrap());
        let url = socket_url(&room);
        let room = Mutex::new(h);
        let (_tx, rx) = mpsc::channel();
        let (stop, online) = (AtomicBool::new(false), AtomicBool::new(false));
        // The default sous finds no pictures, and says so off the frame's own turn.
        let sous = TasksFrom(Mutex::new(mpsc::channel().1), mpsc::channel().0);
        let to = std::thread::scope(|s| {
            let relay = s.spawn(|| {
                let (tcp, _) = l.accept().unwrap();
                let mut ws = tungstenite::accept(tcp).unwrap();
                ws.read().unwrap();
                let hello = serde_json::json!({"v": 1, "type": "hello", "member": "host", "role": "host", "admitted": true, "seq": 99, "libraryUnicast": true});
                ws.send(Message::text(hello.to_string())).unwrap();
                ws.send(Message::text(serde_json::to_string(&ask).unwrap()))
                    .unwrap();
                ws.get_ref()
                    .set_read_timeout(Some(Duration::from_secs(60)))
                    .unwrap();
                let to = loop {
                    let Ok(Message::Text(t)) = ws.read() else {
                        break None;
                    };
                    let f: Frame = serde_json::from_str(&t).unwrap();
                    if f.kind == crate::library_room::REPLY_KIND {
                        break f.to;
                    }
                };
                stop.store(true, Ordering::Relaxed);
                to
            });
            run(
                &room,
                &sous,
                None,
                &owner,
                &tokens(),
                &url,
                &rx,
                &stop,
                &online,
                &|| {},
            );
            relay.join().unwrap()
        });
        assert_eq!(to.as_deref(), Some("m1"));
    }

    #[test]
    fn the_window_reads_the_room_again_after_a_check_in_ask_only_when_who_is_in_changed() {
        use crate::library_room::Ask;
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        let mut owner = sam();
        owner.0[0].role = crate::room::RoomRole::Owner;
        h.admit("m1", &FakeSous::default(), &owner).1.unwrap();
        let asks = [
            Ask::List {},
            Ask::CheckIn {},
            Ask::CheckIns {},
            Ask::CheckIns {},
            Ask::List {},
        ]
        .map(|a| library_ask(&h, "m1", &a));
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut room = h.room.clone();
        room.relay = format!("http://{}", l.local_addr().unwrap());
        let url = socket_url(&room);
        let room = Mutex::new(h);
        let (_tx, rx) = mpsc::channel();
        let (stop, online) = (AtomicBool::new(false), AtomicBool::new(false));
        let told = std::sync::atomic::AtomicUsize::new(0);
        let sous = FakeSous::default();
        // How often the window had been told by the time each ask was answered.
        let counts = std::thread::scope(|s| {
            let relay = s.spawn(|| {
                let (tcp, _) = l.accept().unwrap();
                let mut ws = tungstenite::accept(tcp).unwrap();
                ws.read().unwrap();
                let hello = serde_json::json!({"v": 1, "type": "hello", "member": "host", "role": "host", "admitted": true, "seq": 99, "libraryUnicast": true});
                ws.send(Message::text(hello.to_string())).unwrap();
                ws.get_ref()
                    .set_read_timeout(Some(Duration::from_secs(60)))
                    .unwrap();
                let mut sent = 0;
                let counts = asks.each_ref().map(|ask| {
                    sent += 1;
                    if sent == 3 {
                        // An old name, until the relay's list is read to check their role.
                        room.lock().unwrap().room.members[0].name = "Samuel".into();
                    }
                    ws.send(Message::text(serde_json::to_string(ask).unwrap()))
                        .unwrap();
                    while let Ok(Message::Text(t)) = ws.read() {
                        let f: Frame = serde_json::from_str(&t).unwrap();
                        if f.kind == crate::library_room::REPLY_KIND {
                            return Some(told.load(Ordering::Relaxed));
                        }
                    }
                    None
                });
                stop.store(true, Ordering::Relaxed);
                counts
            });
            run(
                &room,
                &sous,
                None,
                &owner,
                &tokens(),
                &url,
                &rx,
                &stop,
                &online,
                &|| {
                    told.fetch_add(1, Ordering::Relaxed);
                },
            );
            relay.join().unwrap()
        });
        let counts = counts.map(|c| c.expect("no answer"));
        let told: Vec<usize> = counts.windows(2).map(|w| w[1] - w[0]).collect();
        assert_eq!(told, [0, 1, 0, 1], "check-in, new name, no news, Library");
    }

    /// A project whose tasks are read once `go` says what they are.
    struct TasksFrom(Mutex<Receiver<&'static str>>, mpsc::Sender<()>);

    impl Sous for TasksFrom {
        fn send(
            &self,
            _: &str,
            _: Option<&str>,
            _: &crate::chat::Author,
            _: Option<String>,
        ) -> Result<crate::chat::Event, crate::room::Undelivered> {
            Err(crate::room::Undelivered::NotSent("not sent here".into()))
        }
        fn thread(&self) -> Result<Vec<crate::chat::Event>, String> {
            Ok(Vec::new())
        }
        fn beads(&self) -> Result<serde_json::Value, String> {
            let _ = self.1.send(());
            let title = (self.0.lock().unwrap().recv()).map_err(|e| e.to_string())?;
            Ok(serde_json::json!([{"id": "t-1", "title": title, "status": "open"}]))
        }
        fn agents(
            &self,
            _: &std::collections::BTreeSet<String>,
        ) -> Result<serde_json::Value, String> {
            Err("not read".into())
        }
    }

    #[test]
    fn a_task_list_read_while_the_connection_was_down_is_not_sent_when_it_is_back() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        h.admit("m1", &FakeSous::default(), &sam()).1.unwrap();
        let key = crate::seal::RoomKey::decode(&h.room.key).unwrap();
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut room = h.room.clone();
        room.relay = format!("http://{}", l.local_addr().unwrap());
        let url = socket_url(&room);
        let room_id = room.room.clone();
        let room = Mutex::new(h);
        let (_tx, rx) = mpsc::channel();
        let (stop, online) = (AtomicBool::new(false), AtomicBool::new(false));
        let (tasks, go) = mpsc::channel();
        let (began, begun) = mpsc::channel();
        let sous = TasksFrom(Mutex::new(go), began);
        let quiet = FakeSous::default();
        let first = std::thread::scope(|s| {
            let relay = s.spawn(|| {
                let (tasks, begun) = (tasks, begun);
                let greet = || {
                    let (tcp, _) = l.accept().unwrap();
                    let mut ws = tungstenite::accept(tcp).unwrap();
                    ws.read().unwrap();
                    ws
                };
                let hello = serde_json::json!({"v": 1, "type": "hello", "member": "host", "role": "host", "admitted": true, "seq": 0});
                let hello = || Message::text(hello.to_string());
                let mut ws = greet();
                ws.send(hello()).unwrap();
                begun.recv().unwrap();
                drop(ws);
                let mut ws = greet();
                tasks.send("old").unwrap();
                // Time for that read to end before the relay says hello.
                std::thread::sleep(Duration::from_secs(2));
                ws.send(hello()).unwrap();
                tasks.send("new").unwrap();
                ws.get_ref()
                    .set_read_timeout(Some(Duration::from_millis(200)))
                    .unwrap();
                let until = Instant::now() + Duration::from_secs(30);
                let mut first = None;
                while first.is_none() && Instant::now() < until {
                    let Ok(Message::Text(t)) = ws.read() else {
                        continue;
                    };
                    let f: Frame = serde_json::from_str(&t).unwrap();
                    if f.kind == "beads" {
                        first = f.body;
                    }
                }
                stop.store(true, Ordering::Relaxed);
                first
            });
            run(
                &room,
                &quiet,
                Some(&sous),
                &sam(),
                &tokens(),
                &url,
                &rx,
                &stop,
                &online,
                &|| {},
            );
            relay.join().unwrap().expect("a task list")
        });
        let (_, plain) = key
            .open(crate::seal::Sender::Host, "beads", &room_id, &first)
            .unwrap();
        let sent: serde_json::Value = serde_json::from_slice(&plain).unwrap();
        assert_eq!(sent["beads"][0]["title"], "new");
    }

    /// A project whose thread is read just as everything is stopped.
    struct StoppedWhileReading<'a>(&'a AtomicBool);

    impl Sous for StoppedWhileReading<'_> {
        fn send(
            &self,
            _: &str,
            _: Option<&str>,
            _: &crate::chat::Author,
            _: Option<String>,
        ) -> Result<crate::chat::Event, crate::room::Undelivered> {
            Err(crate::room::Undelivered::NotSent("not sent here".into()))
        }
        fn thread(&self) -> Result<Vec<crate::chat::Event>, String> {
            self.0.store(true, Ordering::Relaxed);
            Ok(vec![crate::chat::Event::Posted {
                id: "P0".into(),
                at: 1,
                file: "P0.md".into(),
                text: "after the stop".into(),
                by_concierge: false,
                answers: None,
            }])
        }
        fn beads(&self) -> Result<serde_json::Value, String> {
            Err("not read".into())
        }
        fn agents(
            &self,
            _: &std::collections::BTreeSet<String>,
        ) -> Result<serde_json::Value, String> {
            Err("not read".into())
        }
    }

    #[test]
    fn what_a_read_finds_after_the_stop_is_not_shared() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        h.admit("m1", &FakeSous::default(), &sam()).1.unwrap();
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut room = h.room.clone();
        room.relay = format!("http://{}", l.local_addr().unwrap());
        let url = socket_url(&room);
        let room = Mutex::new(h);
        let (_tx, rx) = mpsc::channel();
        let (stop, online) = (AtomicBool::new(false), AtomicBool::new(false));
        let sous = StoppedWhileReading(&stop);
        std::thread::scope(|s| {
            s.spawn(|| {
                let (tcp, _) = l.accept().unwrap();
                let mut ws = tungstenite::accept(tcp).unwrap();
                ws.read().unwrap();
                let hello = serde_json::json!({"v": 1, "type": "hello", "member": "host", "role": "host", "admitted": true, "seq": 0});
                ws.send(Message::text(hello.to_string())).unwrap();
                while ws.read().is_ok() {}
            });
            run(
                &room,
                &sous,
                None,
                &sam(),
                &tokens(),
                &url,
                &rx,
                &stop,
                &online,
                &|| {},
            );
        });
        assert!(stop.load(Ordering::Relaxed), "the thread was read");
        assert_eq!(room.lock().unwrap().shown(), 0);
    }

    /// A project whose tasks can't be read until `free`, as with a tracker that hangs.
    struct SlowTasks {
        free: AtomicBool,
        said: Mutex<Vec<crate::chat::Event>>,
    }

    impl Sous for SlowTasks {
        fn send(
            &self,
            _: &str,
            _: Option<&str>,
            _: &crate::chat::Author,
            _: Option<String>,
        ) -> Result<crate::chat::Event, crate::room::Undelivered> {
            Err(crate::room::Undelivered::NotSent("not sent here".into()))
        }
        fn thread(&self) -> Result<Vec<crate::chat::Event>, String> {
            Ok(self.said.lock().unwrap().clone())
        }
        fn beads(&self) -> Result<serde_json::Value, String> {
            let until = Instant::now() + Duration::from_secs(60);
            while !self.free.load(Ordering::Relaxed) && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(20));
            }
            Err("timed out".into())
        }
        fn agents(
            &self,
            _: &std::collections::BTreeSet<String>,
        ) -> Result<serde_json::Value, String> {
            Err("not read".into())
        }
    }

    #[test]
    fn while_the_tasks_cant_be_read_guests_are_answered_see_the_host_and_hear_the_agents() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        h.admit("m1", &sous, &sam()).1.unwrap();
        let slow = SlowTasks {
            free: AtomicBool::new(false),
            said: Mutex::default(),
        };
        let chat = send(&h, 100, "m1", "c1", serde_json::json!({"text": "hi"}));
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut room = h.room.clone();
        room.relay = format!("http://{}", l.local_addr().unwrap());
        let url = socket_url(&room);
        let room = Mutex::new(h);
        let (_tx, rx) = mpsc::channel();
        let (stop, online) = (AtomicBool::new(false), AtomicBool::new(false));
        let got = std::thread::scope(|s| {
            let relay = s.spawn(|| {
                let got = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    hear(&l, &chat, &slow)
                }));
                stop.store(true, Ordering::Relaxed);
                slow.free.store(true, Ordering::Relaxed);
                got
            });
            run(
                &room,
                &sous,
                Some(&slow),
                &sam(),
                &tokens(),
                &url,
                &rx,
                &stop,
                &online,
                &|| {},
            );
            relay.join().unwrap()
        });
        let got = got.unwrap_or_else(|e| std::panic::resume_unwind(e));
        assert!(heard_enough(&got), "{got:?}");
    }

    /// The answer to a guest's message, the host still there, and what an agent said.
    fn heard_enough(got: &[Frame]) -> bool {
        [("ack", 1), ("presence", 3), ("event", 1)]
            .iter()
            .all(|(kind, n)| got.iter().filter(|f| f.kind == *kind).count() >= *n)
    }

    /// A relay stand-in: hello, then a guest's `chat` and something an agent says once the host
    /// has had time to start its reads. What the host sends
    /// after that, until it is enough or 30 s went by.
    fn hear(l: &TcpListener, chat: &Frame, slow: &SlowTasks) -> Vec<Frame> {
        let (tcp, _) = l.accept().unwrap();
        let mut ws = tungstenite::accept(tcp).unwrap();
        ws.read().unwrap();
        let hello = serde_json::json!({"v": 1, "type": "hello", "member": "host", "role": "host", "admitted": true, "seq": 99});
        ws.send(Message::text(hello.to_string())).unwrap();
        std::thread::sleep(Duration::from_secs(1));
        ws.send(Message::text(serde_json::to_string(chat).unwrap()))
            .unwrap();
        slow.said.lock().unwrap().push(crate::chat::Event::Reply {
            id: "T0".into(),
            at: 1,
            file: "T0.md".into(),
            seq: None,
            from: None,
            is_final: true,
            text: "done".into(),
        });
        ws.get_ref()
            .set_read_timeout(Some(Duration::from_millis(200)))
            .unwrap();
        let until = Instant::now() + Duration::from_secs(30);
        let mut got = Vec::new();
        while Instant::now() < until && !heard_enough(&got) {
            match ws.read() {
                Ok(Message::Text(t)) => got.push(serde_json::from_str(&t).unwrap()),
                Ok(_) => {}
                Err(tungstenite::Error::Io(e))
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) => {}
                Err(_) => break,
            }
        }
        got
    }

    #[test]
    fn after_a_reconnect_the_backlog_is_handled_exactly_once() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        h.admit("m1", &sous, &sam()).1.unwrap();
        let mut frames: Vec<Frame> = (1..=3)
            .map(|n| {
                send(
                    &h,
                    n,
                    "m1",
                    &format!("c{n}"),
                    serde_json::json!({"text": format!("message {n}")}),
                )
            })
            .collect();
        // A redeem announced between the two sockets: the third message moves up a seq.
        frames[2].seq = Some(4);
        frames.insert(
            2,
            Frame {
                v: 1,
                seq: Some(3),
                from: Some("relay".into()),
                kind: "member".into(),
                body: Some(String::new()),
                member: Some("m6".into()),
                name: Some("Ada".into()),
                ..Frame::default()
            },
        );
        // Listed by the relay but never announced in this backlog.
        let listed = crate::room::tests::FakeMembers(vec![
            Member {
                id: "m1".into(),
                name: "Sam".into(),
                admitted: true,
                ..Default::default()
            },
            Member {
                id: "m5".into(),
                name: "Lee".into(),
                admitted: false,
                ..Default::default()
            },
        ]);
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut room = h.room.clone();
        room.relay = format!("http://{}", l.local_addr().unwrap());
        let url = socket_url(&room);
        let room = Mutex::new(h);
        let (_tx, rx) = mpsc::channel();
        let (stop, online) = (AtomicBool::new(false), AtomicBool::new(false));
        let seen = Mutex::new(Vec::new());
        let relay = std::thread::scope(|s| {
            let relay = s.spawn(|| {
                // The first socket drops after two messages; the second one replays
                // the whole backlog, as a relay ignoring `since` would.
                let first = serve(&l, "host-1", 0, &frames[..2], 2);
                // Acks never confirmed by a pong are sent again, then the new one. The
                // new connection signs in with a fresh token, as after a 4002 close.
                let second = serve(&l, "host-2", 2, &frames, 3);
                stop.store(true, Ordering::Relaxed);
                (first, second)
            });
            // What the window would see at each change: members listed, last frame handled.
            run(
                &room,
                &sous,
                None,
                &listed,
                &tokens(),
                &url,
                &rx,
                &stop,
                &online,
                &|| {
                    seen.lock().unwrap().push(
                        room.try_lock()
                            .map_or((usize::MAX, 0), |h| (h.room.members.len(), h.room.last_seq)),
                    )
                },
            );
            relay.join().unwrap()
        });
        let sent: Vec<String> = sous.sent.borrow().iter().map(|s| s.0.clone()).collect();
        assert_eq!(sent, vec!["message 1", "message 2", "message 3"]);
        let h = room.lock().unwrap();
        assert_eq!(h.room.last_seq, 4);
        let ids: Vec<(&str, bool)> = h
            .room
            .members
            .iter()
            .map(|m| (m.id.as_str(), m.admitted))
            .collect();
        assert_eq!(ids, vec![("m1", true), ("m5", false), ("m6", false)]);
        let seen = seen.into_inner().unwrap();
        // Online before the list is read, then the listed newcomer, then the announced
        // one (seq 3, before message 3 at seq 4): no other change looks like these.
        for want in [(1, 0), (2, 0), (3, 3)] {
            assert!(seen.contains(&want), "{want:?} in {seen:?}");
        }
        assert_eq!(acks(&h, &relay.0).len(), 2);
        let again = acks(&h, &relay.1);
        assert_eq!(&again[..2], &acks(&h, &relay.0)[..]);
        assert!(matches!(&again[2], Ack::Sent { message } if *message == sous.ids.borrow()[2]));
        // Each connection announces the host and its Library capability, sealed.
        for got in [&relay.0, &relay.1] {
            let p = got
                .iter()
                .find(|f| f.kind == "presence")
                .expect("a presence frame");
            let (_, plain) = crate::seal::RoomKey::decode(&h.room.key)
                .unwrap()
                .open(
                    crate::seal::Sender::Host,
                    "presence",
                    "r1",
                    p.body.as_deref().unwrap(),
                )
                .unwrap();
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&plain).unwrap(),
                serde_json::json!({"host": "online", "libraryRecipient": true, "libraryUnicast": true})
            );
        }
    }

    /// A relay stand-in for one short connection: answers the auth with hello, then each text
    /// frame with `refuse` when given, and keeps what it got until the client closes.
    fn one_shot_relay(refuse: Option<&'static str>) -> (String, mpsc::Receiver<Vec<Frame>>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let (tcp, _) = l.accept().unwrap();
            let mut ws = tungstenite::accept(tcp).unwrap();
            let auth: serde_json::Value =
                serde_json::from_str(ws.read().unwrap().to_text().unwrap()).unwrap();
            assert_eq!(
                auth["since"].as_u64(),
                Some(REPLAY_NOTHING),
                "nothing replayed"
            );
            ws.send(Message::text(r#"{"v":1,"type":"hello","seq":5}"#))
                .unwrap();
            let mut got = Vec::new();
            loop {
                match ws.read() {
                    Ok(Message::Text(t)) => {
                        got.push(serde_json::from_str::<Frame>(&t).unwrap());
                        if let Some(code) = refuse {
                            let e = serde_json::json!({"v": 1, "type": "error", "error": code});
                            ws.send(Message::text(e.to_string())).unwrap();
                        }
                    }
                    Ok(_) => {}
                    Err(_) => break,
                }
            }
            let _ = tx.send(got);
        });
        (base, rx)
    }

    fn notice(to: &str) -> Frame {
        Frame {
            v: 1,
            kind: "dm".into(),
            to: Some(to.into()),
            body: Some("sealed".into()),
            ..Frame::default()
        }
    }

    #[test]
    fn a_one_shot_post_sends_every_frame_and_returns_once_the_relay_has_them() {
        let (base, got) = one_shot_relay(None);
        let frames = [notice("user_a"), notice("user_b")];
        post_frames(
            &base,
            "0123456789abcdef0123456789abcdef",
            &tokens(),
            &frames,
        )
        .unwrap();
        let got = got.recv_timeout(Duration::from_secs(10)).unwrap();
        assert_eq!(got, frames);
    }

    #[test]
    fn a_one_shot_post_the_relay_refuses_says_so() {
        let (base, _got) = one_shot_relay(Some("bad_dm"));
        let e = post_frames(
            &base,
            "0123456789abcdef0123456789abcdef",
            &tokens(),
            &[notice("user_a")],
        )
        .unwrap_err();
        assert!(e.contains("bad_dm"), "{e}");
    }

    #[test]
    fn a_one_shot_post_with_no_sign_in_sends_nothing() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let none: Token = std::sync::Arc::new(|_| Err("not signed in".into()));
        let room = "0123456789abcdef0123456789abcdef";
        assert!(post_frames(&base, room, &none, &[notice("user_a")]).is_err());
        l.set_nonblocking(true).unwrap();
        assert!(l.accept().is_err(), "no connection was made");
    }

    /// A relay whose member list says who is connected: `online` for everyone listed.
    struct Connected(Result<bool, String>);

    impl Members for Connected {
        fn list(&self) -> Result<Vec<Member>, String> {
            Ok(Vec::new())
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
            Err("down".into())
        }
        fn online(&self) -> Result<bool, String> {
            self.0.clone()
        }
    }

    /// Counts how often the room loop asks for a new connection for its reads.
    #[derive(Default)]
    struct Fresh(std::sync::atomic::AtomicUsize);

    impl Members for Fresh {
        fn list(&self) -> Result<Vec<Member>, String> {
            Ok(Vec::new())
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
            Err("down".into())
        }
        fn fresh_connection(&self) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn each_new_socket_gives_the_rooms_reads_a_new_connection() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let h = host_room(d.path());
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut room = h.room.clone();
        room.relay = format!("http://{}", l.local_addr().unwrap());
        let url = socket_url(&room);
        let room = Mutex::new(h);
        let (_tx, rx) = mpsc::channel();
        let (stop, online) = (AtomicBool::new(false), AtomicBool::new(false));
        let members = Fresh::default();
        std::thread::scope(|s| {
            s.spawn(|| {
                // Two sockets, each dropped once the host has signed in on it.
                for _ in 0..2 {
                    let (tcp, _) = l.accept().unwrap();
                    let mut ws = tungstenite::accept(tcp).unwrap();
                    ws.read().unwrap();
                }
                stop.store(true, Ordering::Relaxed);
            });
            run(
                &room,
                &sous,
                None,
                &members,
                &tokens(),
                &url,
                &rx,
                &stop,
                &online,
                &|| {},
            );
        });
        assert_eq!(members.0.load(Ordering::SeqCst), 2);
    }

    /// A relay stand-in for the heartbeat: hello, then the host's frames for `quiet`, then a
    /// guest's word that it came, then the host's frames for 3 s more. Returns when each
    /// presence came, counted from the hello and from the guest's word.
    fn hear_presence(
        l: &TcpListener,
        here: &Frame,
        quiet: Duration,
    ) -> (Vec<Duration>, Vec<Duration>) {
        let (tcp, _) = l.accept().unwrap();
        let mut ws = tungstenite::accept(tcp).unwrap();
        ws.read().unwrap();
        let hello = serde_json::json!({"v": 1, "type": "hello", "member": "host", "role": "host", "admitted": true, "seq": 0, "libraryUnicast": true});
        ws.send(Message::text(hello.to_string())).unwrap();
        ws.get_ref()
            .set_read_timeout(Some(Duration::from_millis(100)))
            .unwrap();
        let listen = |ws: &mut tungstenite::WebSocket<TcpStream>, until: Instant| {
            let start = Instant::now();
            let mut at = Vec::new();
            while Instant::now() < until {
                match ws.read() {
                    Ok(Message::Text(t)) => {
                        let f: Frame = serde_json::from_str(&t).unwrap();
                        if f.kind == "presence" {
                            at.push(start.elapsed());
                        }
                    }
                    Ok(_) => {}
                    Err(tungstenite::Error::Io(e))
                        if matches!(
                            e.kind(),
                            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                        ) => {}
                    Err(e) => panic!("the host's socket closed: {e}"),
                }
            }
            at
        };
        let before = listen(&mut ws, Instant::now() + quiet);
        ws.send(Message::text(serde_json::to_string(here).unwrap()))
            .unwrap();
        let after = listen(&mut ws, Instant::now() + Duration::from_secs(3));
        (before, after)
    }

    /// Runs the host's room loop against `members` until `hear_presence` is done.
    fn presence_with(members: &dyn Members, quiet: Duration) -> (Vec<Duration>, Vec<Duration>) {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let h = host_room(d.path());
        let key = crate::seal::RoomKey::decode(&h.room.key).unwrap();
        let here = Frame {
            v: 1,
            from: Some("m1".into()),
            kind: "presence".into(),
            body: Some(key.seal(
                crate::seal::Sender::Guest,
                "presence",
                "r1",
                crate::room::GUEST_HERE,
                b"{}",
            )),
            ..Frame::default()
        };
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut room = h.room.clone();
        room.relay = format!("http://{}", l.local_addr().unwrap());
        let url = socket_url(&room);
        let room = Mutex::new(h);
        let (_tx, rx) = mpsc::channel();
        let (stop, online) = (AtomicBool::new(false), AtomicBool::new(false));
        std::thread::scope(|s| {
            let relay = s.spawn(|| {
                let heard = hear_presence(&l, &here, quiet);
                stop.store(true, Ordering::Relaxed);
                heard
            });
            run(
                &room,
                &sous,
                None,
                members,
                &tokens(),
                &url,
                &rx,
                &stop,
                &online,
                &|| {},
            );
            relay.join().unwrap()
        })
    }

    #[test]
    fn an_invited_owner_counts_from_the_relays_greeting_and_again_from_each_ping_it_answers() {
        use crate::room::{is_admitted_owner, tests::FakeMembers, RoomRole};
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        let mut members: FakeMembers = sam();
        members.0[0].role = RoomRole::Owner;
        h.room.members = members.0.clone();
        let id = h.room.members[0].id.clone();
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut at = h.room.clone();
        at.relay = format!("http://{}", l.local_addr().unwrap());
        let url = socket_url(&at);
        let project = h.room.project.clone();
        let owner = || is_admitted_owner(d.path(), &project, &id);
        h.confirm(0);
        let room = Mutex::new(h);
        let (_tx, rx) = mpsc::channel();
        let (stop, online) = (AtomicBool::new(false), AtomicBool::new(false));
        let within = |secs| {
            let until = Instant::now() + Duration::from_secs(secs);
            while !owner() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(50));
            }
            owner()
        };
        std::thread::scope(|s| {
            s.spawn(|| {
                let (tcp, _) = l.accept().unwrap();
                let mut ws = tungstenite::accept(tcp).unwrap();
                ws.read().unwrap();
                let hello = r#"{"v":1,"type":"hello","member":"host","role":"host","admitted":true,"seq":0}"#;
                ws.send(Message::text(hello)).unwrap();
                // Reading answers the host's pings.
                while ws.read().is_ok() {}
            });
            let asked = s.spawn(|| {
                let greeted = within(10);
                room.lock().unwrap().confirm(0);
                let old = owner();
                let answered = within(PING_EVERY.as_secs() + 10);
                stop.store(true, Ordering::Relaxed);
                (greeted, old, answered)
            });
            run(
                &room,
                &sous,
                None,
                &members,
                &tokens(),
                &url,
                &rx,
                &stop,
                &online,
                &|| {},
            );
            assert_eq!(asked.join().unwrap(), (true, false, true));
        });
    }

    #[test]
    fn with_nobody_else_connected_the_host_sends_no_heartbeat_until_a_guest_comes() {
        // Longer than one heartbeat's gap: a host sending on a timer would show one.
        let (before, after) = presence_with(&Connected(Ok(false)), Duration::from_secs(17));
        assert_eq!(before.len(), 1, "only the one at connect: {before:?}");
        assert!(before[0] < Duration::from_secs(1), "{before:?}");
        assert_eq!(after.len(), 1, "one answer to the guest: {after:?}");
        assert!(after[0] < Duration::from_secs(1), "{after:?}");
    }

    #[test]
    fn a_guest_who_comes_between_heartbeats_hears_the_host_at_once() {
        // Someone is already connected, so the heartbeat runs; the next is due 15 s after
        // the one at connect, and the guest comes 5 s in.
        let (before, after) = presence_with(&Connected(Ok(true)), Duration::from_secs(5));
        assert_eq!(before.len(), 1, "{before:?}");
        assert_eq!(after.len(), 1, "an answer, not the next beat: {after:?}");
        assert!(after[0] < Duration::from_secs(1), "{after:?}");
    }

    #[test]
    fn a_host_that_cant_tell_who_is_connected_keeps_sending() {
        let (before, _) = presence_with(
            &Connected(Err("no `online` field".into())),
            Duration::from_secs(17),
        );
        assert_eq!(before.len(), 2, "at connect and 15 s later: {before:?}");
        assert!(
            (Duration::from_secs(14)..Duration::from_secs(17)).contains(&before[1]),
            "{before:?}"
        );
    }

    #[test]
    fn the_heartbeat_goes_every_15_s_only_while_someone_may_hear_it() {
        let t0 = Instant::now();
        let s = |n: u64| t0 + Duration::from_secs(n);
        let mut b = Beat::new(t0);
        // Before the relay says, it sends.
        assert!(!b.due(s(14)));
        assert!(b.due(s(15)));
        b.sent(s(15));
        b.read(Ok(false), s(16));
        assert!(!b.due(s(31)));
        assert!(!b.due(s(600)), "nobody connected: none at all");
        // A guest's frame says someone is here, whatever the last read said.
        b.heard(s(600));
        assert!(b.due(s(600)));
        b.sent(s(600));
        assert!(!b.due(s(614)));
        assert!(b.due(s(615)));
        // A read started before that guest spoke doesn't count them gone.
        b.read(Ok(false), s(599));
        assert!(b.due(s(615)));
        // A read started after they spoke does.
        b.read(Ok(false), s(601));
        assert!(!b.due(s(615)));
        b.read(Ok(true), s(620));
        assert!(b.due(s(620)));
        // A read that fails can't say: it sends.
        b.read(Ok(false), s(621));
        b.read(Err("down".into()), s(622));
        assert!(b.due(s(622)));
        // Answers to a guest's word come at most once a second.
        b.sent(s(700));
        assert!(!b.answer_due(t0 + Duration::from_millis(700_500)));
        assert!(b.answer_due(s(701)));
    }

    #[test]
    fn only_someone_let_in_and_connected_counts_as_hearing_the_heartbeat() {
        let list = |rows: serde_json::Value| anyone_online(&serde_json::json!({ "members": rows }));
        assert_eq!(list(serde_json::json!([])), Ok(false));
        assert_eq!(
            list(serde_json::json!([{"id": "a", "admitted": true, "online": false}])),
            Ok(false)
        );
        // The relay keeps someone waiting off the host's frames.
        assert_eq!(
            list(serde_json::json!([{"id": "a", "admitted": false, "online": true}])),
            Ok(false)
        );
        assert_eq!(
            list(serde_json::json!([
                {"id": "a", "admitted": false, "online": true},
                {"id": "b", "admitted": true, "online": true}
            ])),
            Ok(true)
        );
        // A relay from before `online` can't say.
        assert!(list(serde_json::json!([{"id": "a", "admitted": true}])).is_err());
        assert!(anyone_online(&serde_json::json!({})).is_err());
    }

    #[test]
    fn the_relay_member_list_says_whether_anyone_is_connected() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let mut paths = Vec::new();
            for body in [
                r#"{"members":[{"id":"a","name":"Sam","admitted":true,"online":true}]}"#,
                r#"{"members":[{"id":"a","name":"Sam","admitted":true}]}"#,
            ] {
                let (mut tcp, _) = l.accept().unwrap();
                let mut req = [0u8; 4096];
                let n = std::io::Read::read(&mut tcp, &mut req).unwrap();
                let head = String::from_utf8_lossy(&req[..n]).to_string();
                paths.push(head.lines().next().unwrap_or_default().to_string());
                let reply = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                std::io::Write::write_all(&mut tcp, reply.as_bytes()).unwrap();
            }
            paths
        });
        let api = Api::at(&base, "r1", tokens());
        assert_eq!(api.online(), Ok(true));
        assert!(api.online().is_err(), "no `online` field");
        assert_eq!(
            server.join().unwrap(),
            vec!["GET /api/rooms/r1/members HTTP/1.1"; 2]
        );
    }
}
