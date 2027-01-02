//! The host's side of a room (multiplayer). The host app turns `send` frames
//! into tickets for the room project's Concierge or an agent in that project.
//! It carries the member's identity on the ticket and broadcasts the thread, beads and agents back.
//!
//! Identity comes from the relay, never the frame: `from` is the member id the
//! relay authenticated, and the name is the host's own record of that member.
//! The host checks membership and role before sending a message or carrying out a room action.

use crate::arci_lists::Entry;
use crate::audit::Approval;
use crate::canvas_room::{Cursor, Incoming, Part, Seen};
use crate::chat::{Author, Event, Fate};
use crate::front_facts::{note_heard, Agents, Heard, RoomFacts, Sent, Tasks};
use crate::instant::scope::{Act, Ask, Counted, Hold, Refusal, Verdict};
use crate::seal::{valid_id, RoomKey, Sender};
use crate::task_changes::{asked_in, Changes, Look, Picks};
use serde::de::IgnoredAny;
use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, BTreeSet};

pub(crate) mod answer_names;
mod check_ins;
mod hires;
mod key_change;
mod owner_asks;

pub use check_ins::Ages as CheckInAges;
pub use hires::{AddedHire, HireStart, STARTS_ITSELF, WAITS_FOR_ROOM};
pub use key_change::{HostKeys, KeyChange, KeyRelay, KeyState, Why, CHANGING};
#[cfg(test)]
pub(crate) use owner_asks::agent_of;
pub(crate) use owner_asks::person_in;
pub use owner_asks::OwnerAgentRef;
use std::hash::{Hash, Hasher};
use std::io;
use std::path::{Path, PathBuf};

/// What `Members::list` says when the relay no longer has the room.
pub const ROOM_GONE: &str = "the server no longer has this shared project";

/// The `from` the relay gives the host's own frames.
pub const HOST: &str = "host";
/// The id of the sealed presence a guest sends when its socket comes up, so the host's app
/// says it is here at once. It starts like a Library part's, since the relay passes a guest's
/// presence with that start to the host alone, an older one included; an older host's app
/// takes it for a Library part it can't read and drops it.
pub const GUEST_HERE: &str = "lib-here";
/// The `from` of frames the relay writes itself.
pub const RELAY: &str = "relay";
/// A reply posted on a shared item's page, which the relay passes on from whoever it signed in.
const SHARE_REPLY: &str = "share-reply";
/// The most of the host's own replies from shared item pages kept to post again.
const HOST_REPLIES_KEPT: usize = 20;
/// Messages remembered for dedupe; a guest resends only its unacked few.
const DONE_MAX: usize = 1000;

/// A relay frame: `{v, seq, from, type, body}`, plus the relay's own `hello`/`error`.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct Frame {
    #[serde(default)]
    pub v: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    /// An outgoing Library reply's destination. The relay strips it when delivering it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    /// In the relay's host hello, whether it routes private Library replies.
    #[serde(
        default,
        rename = "libraryUnicast",
        skip_serializing_if = "Option::is_none"
    )]
    pub library_unicast: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry: Option<bool>,
    /// In the relay's hello, whether it carries direct messages.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dm: Option<bool>,
    /// In the relay's host hello, whether it carries private channels' `channel` frames.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channels: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// A relay `member` frame's new member, in plain beside an empty body.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// A relay `member` frame: where the member's photo is, when they have one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub photo: Option<String>,
    /// A relay `member` frame's role for the new member, from the invite they redeemed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<RoomRole>,
    /// A relay `member` frame: the relay let them in at once, through a reusable secret link.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub admitted: Option<bool>,
    /// A relay `member` frame: they left while waiting for Admit, or were taken out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub left: Option<bool>,
    /// A relay `member` frame with `left`: the domain that let them in, where Clerk no longer
    /// says they hold a verified mailbox, so the relay took them out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub left_domain: Option<String>,
    /// A relay `member` frame with `left`: the creator closed the domain that let them in, which
    /// takes them out as Remove does.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub taken_out: Option<bool>,
    /// A relay `member` frame: the host removed them, and they redeemed an invite since. The
    /// relay keeps that mark until the host's app admits them; it lets them in meanwhile only
    /// through a reusable link (`admitted`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub returning: Option<bool>,
    /// A relay `member` frame: the id of the invite or link they redeemed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invite: Option<String>,
    /// A relay `member` frame: how they came in, `link` (single-use), `reusable` or `address` (an
    /// email invite the project server made). An older relay doesn't say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    /// A relay `member` frame, to the project's creator alone: how someone with no name came in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub joined: Option<Came>,
}

/// How and when a member with no name came in, as the relay tells the project's creator, so they
/// can tell who it is: `by` is `link`, `reusable`, `address` or `domain` (with the `domain`), and
/// absent for someone who joined before the relay recorded it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Came {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domain: Option<String>,
    /// Milliseconds since the epoch; 0 when the relay didn't say.
    #[serde(default)]
    pub at: u64,
}

/// The frame type of an epoch announcement the host sends a member who is behind.
pub const EPOCH: &str = "epoch";

/// The frame type of a thread event in a private channel, sealed with that channel's key.
pub const CHANNEL: &str = "channel";

/// Why a Viewer's message goes nowhere.
pub const VIEWER_ONLY: &str = "Viewers can only look";

/// What the host is told on approving a message held since before the project moved.
const HELD_MOVED: &str =
    "This project's chat moved to its server, so this message can't go. They've been told to write there";

/// Why a guest's message to a project that moved to its server goes nowhere: the room carries none of
/// its chat any more, so they would never see the answer.
const CHAT_MOVED: &str = "This project's chat moved to Yoke on the web, so its agents didn't get this. Open the project there to write to them";

/// What a reply posted on a shared item's page is held and sent under, apart from the ids of the
/// person's own Sends from their Yoke.
const PAGE_REPLY_ID: &str = "share-reply-";

/// Whether the message `id` can't go because the project's chat is on its server. A shared page's
/// reply still goes: its page has said it was sent and can't be told otherwise.
fn moved(id: &str, sous: &dyn Sous) -> bool {
    !id.starts_with(PAGE_REPLY_ID) && sous.on_server()
}

/// [`moved`] for something held: a request to add an agent isn't a message, so it still can go.
fn held_moved(h: &Held, sous: &dyn Sous) -> bool {
    h.hire.is_none() && h.offer.is_none() && moved(&h.id, sous)
}

/// What a guest is told of a message in the thread that Yoke couldn't send after it quit.
const NOT_SENT_SINCE: &str = "The owner's Yoke couldn't send this message. Try again.";

/// Why a message couldn't be delivered.
#[derive(Debug, PartialEq)]
pub enum Undelivered {
    /// Stopped before anything was sent, so nobody got it.
    NotSent(String),
    /// Sending it failed, and it may have gone before it did.
    Unsure(String),
}

impl Undelivered {
    fn why(&self) -> &str {
        match self {
            Self::NotSent(why) | Self::Unsure(why) => why,
        }
    }

    /// What its sender is told.
    fn ack(self) -> Ack {
        match self {
            Self::NotSent(error) => Ack::Refused { error },
            Self::Unsure(error) => Ack::Failed { error },
        }
    }
}

/// What a guest is told when the host's Library files can't be parsed: the parser's message
/// names the file's path on the host's Mac.
const LIBRARY_UNREADABLE: &str = "The Library on the project owner's Mac can't be read right now.";

/// What an Owner's Memory ask hears while the host's app can't tell whose Memory to read.
const MEMORY_UNREADY: &str = "The owner's Memory isn't ready yet. Try again in a moment.";
/// What an Owner's Memory ask hears when the host hasn't turned Memory on for the project.
pub(crate) const MEMORY_OFF: &str = "The owner hasn't turned on Memory for this project.";

/// Whether the host ticked `project` for Memory, as its saved settings say. Settings that
/// can't be read are not taken to mean it's off.
fn memory_on(store: &Path, project: &str) -> Result<bool, String> {
    match crate::store::read_json::<crate::store::Config>(&store.join("config.json")) {
        Ok(config) => Ok(config.is_some_and(|c| c.sparkle_projects.iter().any(|p| p == project))),
        Err(e) => {
            eprintln!("yoke: reading settings for an Owner's Memory ask: {e}");
            Err(MEMORY_UNREADY.into())
        }
    }
}

/// A Library error as a guest may see it. The Library's own messages pass; a file that can't
/// be parsed is logged on the host and answered without its path.
fn guest_library_error(e: std::io::Error) -> String {
    if e.kind() == std::io::ErrorKind::InvalidData {
        eprintln!("yoke: answering a guest's Library ask: {e}");
        return LIBRARY_UNREADABLE.into();
    }
    e.to_string()
}

/// A guest's role in the room, set by the invite they redeemed: Owner, Team lead, Collaborator or
/// Viewer. A Team lead (`lead`) has a Collaborator's powers until the host's own checks for it land.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RoomRole {
    Owner,
    Lead,
    #[default]
    Collaborator,
    /// Also any role a newer relay names that this app doesn't know: the least it may do.
    #[serde(other)]
    Viewer,
}

impl RoomRole {
    /// The role the UI asked for, strictly: an unknown name is an error, never a quiet Viewer.
    pub fn parse(s: &str) -> Option<RoomRole> {
        match s {
            "owner" => Some(RoomRole::Owner),
            "lead" => Some(RoomRole::Lead),
            "collaborator" => Some(RoomRole::Collaborator),
            "viewer" => Some(RoomRole::Viewer),
            _ => None,
        }
    }

    /// Viewer < Collaborator < Team lead < Owner.
    fn rank(self) -> u8 {
        match self {
            RoomRole::Viewer => 0,
            RoomRole::Collaborator => 1,
            RoomRole::Lead => 2,
            RoomRole::Owner => 3,
        }
    }

    /// The name `parse` and the relay read, with no space: what a link carries.
    pub fn code(self) -> &'static str {
        match self {
            RoomRole::Owner => "owner",
            RoomRole::Lead => "lead",
            RoomRole::Collaborator => "collaborator",
            RoomRole::Viewer => "viewer",
        }
    }

    /// What people read. "Owner" is the project's one Owner, its host.
    pub fn label(self) -> &'static str {
        match self {
            RoomRole::Owner => "Admin",
            RoomRole::Lead => "Team lead",
            RoomRole::Collaborator => "Collaborator",
            RoomRole::Viewer => "Viewer",
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Member {
    pub id: String,
    pub name: String,
    /// Where their photo is, when they have one, as the relay last said.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub photo: Option<String>,
    /// Set by the host's own Admit (D13), or by the relay's word only where the host's own act
    /// stands behind it: a live link of theirs (`link_admits`), an email invite (`by` an address), or
    /// an invite emailed to an address the relay says is this member's (`admit_addressee`).
    #[serde(default)]
    pub admitted: bool,
    /// What the relay says this member may do; a room saved before roles reads as Collaborator.
    #[serde(default)]
    pub role: RoomRole,
    /// From the relay's member list: removed by the host, back through an invite since, and
    /// waiting for Admit. Never kept with the room.
    #[serde(default, skip_serializing)]
    pub returning: bool,
    /// Let in before, then asked for the room key again (they left and were invited again, or
    /// joined from another Mac) and waiting for Admit. The host's own record, set when their
    /// new ask takes Admit away and cleared by Admit: no relay frame or list sets it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub asked_again: bool,
    /// From the relay's member list: the invite they last joined by, when it was emailed to an
    /// address Clerk says is theirs. Never kept with the room.
    #[serde(default, skip_serializing)]
    pub addressed: Option<String>,
    /// From the relay's member list, to the project's creator alone: how someone with no name came
    /// in. Never kept or sent with the member, which the host hands Owners: `Room::came` keeps it.
    #[serde(default, skip_serializing)]
    pub joined: Option<Came>,
}

/// Someone a domain let in whom the relay took out once their mailbox there was no longer verified.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LeftDomain {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub photo: Option<String>,
    pub domain: String,
}

/// How many of those the room keeps.
const LEFT_DOMAIN_KEPT: usize = 50;

/// A guest message waiting for Admit or, with Hold on, for the host's approval.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Held {
    pub member: String,
    pub id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    /// A guest's Send to agents: the canvas the host's window snapshots, in place of a ticket of `text`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canvas: Option<CanvasRef>,
    /// How far their window's own edits of that canvas went, which the host's window waits to have
    /// before the snapshot. None from an older Yoke.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drew: Option<String>,
    /// The project's agent the guest asked by name; none means the Concierge.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cook: Option<String>,
    /// The channel they sent it in; none for General.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    /// That channel was private when they wrote this, or when the host's app took it in: so it
    /// stays its people's, though the channel is opened before this goes.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub in_private: bool,
    /// Which time it was private (`channels::Spell`); none when that isn't known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spell: Option<usize>,
    /// How many lists of people the channel had in that time before the one it was for then
    /// (`channels::private_list`); none when that isn't known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub private_list: Option<usize>,
    /// Its request is in the project's audit log. Not yet for one waiting for Admit, or one held
    /// by a version of Yoke that didn't enter it: the host's answer enters it first.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub logged: bool,
    /// An Owner's ask to add an agent, held for the host's Approve in place of a message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hire: Option<HeldHire>,
    /// An Owner's own agent the host removed, offered again and held for the host's Approve of its
    /// return, in place of a message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offer: Option<HeldOffer>,
    /// When the host's app took it in and held it, in ms since the epoch. None for a message
    /// held by a version of Yoke that didn't record it, and for one that is never held.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub held_at: Option<u64>,
    /// Why it waits though it would go without the host's Approve: its agent took its day's
    /// requests from other people, or that count couldn't be checked (`request_cap`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capped: Option<String>,
    /// The host's Approve that met its agent's day of requests from other people, or a new agent
    /// still starting: it stands, so the request goes on its own once it can.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approved: Option<Approval>,
    /// For a canvas waiting for the host's window: the day's place it took, given back if it
    /// never goes to the agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    spent: Option<Spent>,
}

/// An Owner's new agent on its way to starting, or waiting for the host's Approve.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HeldHire {
    pub name: String,
    pub backend: String,
    /// The ask's reply key, kept so the answer can be sealed once the host answers, after a
    /// restart too. Left out of what the window is shown.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub reply: String,
    /// How its start went since the host's Approve; none while it waits for one or is queued.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start: Option<HireStart>,
    /// The Mac had no room for it: approved, it starts by itself once there is some.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub no_room: bool,
    /// The last look for room couldn't tell whether there is any.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unchecked: bool,
    /// The Approve it goes on is in the project's audit log.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    entered: bool,
    /// It goes without the host's Approve. False for one held by a version of Yoke that asked for
    /// it, and once the host pressed Retry.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    unasked: bool,
}

/// An Owner's own agent, which runs on their Mac, waiting for the host's Approve of its first
/// join.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HeldOffer {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mac: Option<crate::agent_mac::Mac>,
    pub name: String,
    /// Which kind of agent it is (`OWNER_RUNTIMES`).
    pub runtime: String,
    /// The ask's reply key, as `HeldHire::reply`. Left out of what the window is shown.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub reply: String,
}

/// An Owner's own agent in the project. It joins without the host's Approve, since it runs on
/// its person's Mac and login; one the host removed waits for it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OwnerAgent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mac: Option<crate::agent_mac::Mac>,
    /// Its person's member id.
    pub member: String,
    pub name: String,
    pub runtime: String,
    /// When it joined, in ms since the epoch: when the host approved it, if it waited for that.
    pub approved_at: u64,
}

/// An Owner's own agent the host removed: offered again, it waits for the host's Approve, so
/// its person can't put it straight back.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RemovedAgent {
    /// Its person's member id.
    pub member: String,
    pub name: String,
}

/// An Owner's own agent as the agents panel lists it, under its person. Yoke has no word yet of
/// what it is doing, so it is never shown as working or idle.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SharedOwnerAgent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mac: Option<crate::agent_mac::Mac>,
    /// Its person's member id.
    pub member: String,
    /// Its person's name as the room lists them; empty when the room has none for them.
    pub owner: String,
    pub name: String,
    /// Which kind of agent it is (`OWNER_RUNTIMES`).
    pub runtime: String,
    /// Offered again after the host removed it, and waiting for their Approve. Only the host's
    /// window lists these: the agents snapshot carries joined agents alone.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub waiting: bool,
}

impl Held {
    /// As the window shows it: without an Owner's reply key.
    pub fn for_window(&self) -> Held {
        let mut h = self.clone();
        if let Some(x) = &mut h.hire {
            x.reply.clear();
        }
        if let Some(x) = &mut h.offer {
            x.reply.clear();
        }
        h
    }
}

/// One canvas of one bead, as a guest's Send to agents names it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CanvasRef {
    pub bead: String,
    pub canvas: String,
}

/// A guest's Send to agents waiting for the host's window to take the snapshot.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CanvasAsk {
    pub member: String,
    pub name: String,
    pub id: String,
    pub bead: String,
    pub canvas: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub drew: Option<String>,
}

/// The ticket that hands a canvas frozen in `dir` to the Concierge.
pub fn canvas_ticket(bead: &str, dir: &str, picture: bool) -> String {
    let layout = if picture {
        ", canvas.png for layout"
    } else {
        ""
    };
    format!("{bead}: work from the canvas at {dir}/ (brief.md first{layout}). It's a snapshot: read it, not the live canvas.")
}

/// What the host tells a guest about one of its messages.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "status")]
pub enum Ack {
    /// In the thread under the id `message`, and ticketed: or, when Yoke quit in between, sent by its
    /// next poll, and the thread says so when that can't be.
    Sent {
        message: String,
    },
    /// Waiting for the host to admit the guest.
    Waiting,
    /// Waiting for the host's approval (Hold is on), or, with `error`, held for why it can't
    /// go yet (its agent took its day's requests from other people).
    Held {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    Refused {
        error: String,
    },
    /// Ticketing failed, maybe after the ticket went out. Final for this id, so
    /// it is never ticketed twice: sending it again takes a new message.
    Failed {
        error: String,
    },
    /// An Owner's ask was done: `reply` is the `Answer`, sealed with the ask's reply key.
    Answered {
        reply: String,
    },
}

#[derive(Clone, Serialize, Deserialize)]
struct Done {
    member: String,
    id: String,
    ack: Ack,
}

/// A member's request going to the agents, kept until its answer is: `message` is its id in the
/// thread. The relay, or the host's Approve, can bring the request again after a restart.
/// `spent` is what it counted against its agent's day. One `answered` that was saved but hadn't
/// gone is kept until the thread says whether it went, for `spent` alone.
#[derive(Clone, Serialize, Deserialize)]
struct Going {
    member: String,
    id: String,
    message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    spent: Option<Spent>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    answered: bool,
}

/// A room as kept in app support (`rooms/<project id>.json`). Holds the room
/// key: never logged, never sent anywhere but the relay.
#[derive(Clone, Serialize, Deserialize)]
pub struct Room {
    pub project: String,
    pub relay: String,
    pub room: String,
    /// The Clerk organization the room belongs to. Required: a room saved
    /// before Clerk sign-in has none and reads as unreadable, so the host is
    /// offered "Forget saved room" instead of a room that can never reconnect.
    pub org: String,
    pub key: String,
    /// An item link can use the room's access checks without starting project sync. The app
    /// never connects to such a room (`Rooms::connect_saved` skips it), so nothing sent to it as
    /// a room frame is read until project sharing turns this off.
    #[serde(default)]
    pub item_shares_only: bool,
    /// Invited people's messages go to the agents without the host's Approve. Off unless the host
    /// turns it on; a room saved with the old `hold` setting reads as off, so it asks.
    #[serde(default)]
    pub auto_approve: bool,
    /// The last relay `seq` handled; the socket asks for what follows it.
    #[serde(default)]
    pub last_seq: u64,
    #[serde(default)]
    pub members: Vec<Member>,
    /// Owners' new agents that started without the host's Approve, for the host's window until
    /// they dismiss them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub added: Vec<AddedHire>,
    /// Previous display names of admitted members, keyed by Clerk id. Kept on the host for
    /// records such as older tasks that carry only the name.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub member_names: BTreeMap<String, Vec<String>>,
    /// How each member with no name came in, for the host's own window; dropped once they have one.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub came: BTreeMap<String, Came>,
    #[serde(default)]
    pub held: Vec<Held>,
    /// Owners' own agents in the project, each under its person's member id.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub owner_agents: Vec<OwnerAgent>,
    /// Owners' own agents the host removed, until the host approves them again.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub removed_agents: Vec<RemovedAgent>,
    /// The host's own replies from a shared item page that couldn't be posted in the chat yet,
    /// oldest first, at most `HOST_REPLIES_KEPT`: tried again on each tick until one goes.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub host_replies: Vec<Held>,
    /// Members the relay took out because the domain that let them in no longer holds a
    /// verified mailbox of theirs, newest last, at most `LEFT_DOMAIN_KEPT`. Not removed by the
    /// host: the People list says "Left <domain>" for each until they join again.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub left_domain: Vec<LeftDomain>,
    /// Members the host removed: anything still arriving from them is dropped.
    #[serde(default)]
    pub revoked: Vec<String>,
    /// Members the host removed whom the relay lists as back through an invite since. They wait
    /// for Admit, and only the host's own Admit lets them in: no relay frame does.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub returned: Vec<String>,
    /// Removals the relay said it recorded. One in `revoked` but not here went to a relay that
    /// didn't say, which lost it if the person had just left: it goes again (`resend_removals`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub recorded: Vec<String>,
    /// Invites made, so closing the room can withdraw the unused ones.
    #[serde(default)]
    pub invites: Vec<String>,
    /// The host's reusable secret links, at most one per role, each also in `invites`.
    /// Their secrets are kept so the link can be shown again.
    #[serde(default)]
    pub links: Vec<SecretLink>,
    #[serde(default)]
    done: Vec<Done>,
    /// Requests being sent to the agents now.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    going: Vec<Going>,
    /// Thread events already broadcast.
    #[serde(default)]
    shown: usize,
    /// The latest thread events broadcast, by channel and whom they went to.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    heard: Vec<Heard>,
    #[serde(default)]
    snapshots: BTreeMap<String, u64>,
    /// Who was let in when each of `snapshots` was sent.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    snapshots_to: BTreeMap<String, BTreeSet<String>>,
    /// What became blocked or done, sent with the beads to tell the members it concerns.
    #[serde(default)]
    changes: Changes,
    /// Guests' Sends to agents released to the host's window, until it answers each.
    #[serde(default)]
    asking: Vec<Held>,
    /// Secret links revoked while this room was open, newest last, at most `REVOKED_KEPT`.
    #[serde(default)]
    pub revoked_links: Vec<RevokedLink>,
    /// Who made each single-use invite the relay still lists, by invite id. One made before
    /// this was kept has no entry: its maker is unknown. Each entry is a person's invite;
    /// reading the history drops those the relay no longer lists.
    #[serde(default)]
    pub invited_by: BTreeMap<String, Maker>,
    /// The token in each outstanding single-use invite's link, by invite id, until a guest's ask
    /// for the room key proves it holds one (`keywrap`).
    #[serde(default)]
    key_tokens: BTreeMap<String, String>,
    /// The one-time public key each guest joining by a key-less link asked for the room key with,
    /// and the token its ask proved: the key is only ever wrapped to this one, once the host
    /// admits them.
    #[serde(default)]
    key_asks: BTreeMap<String, KeyAsk>,
    /// The person each invite made by Admit on a request to join was for, by invite id. Their own
    /// ask for the room key under it admits them with no second press; anyone else's waits.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    join_invites: BTreeMap<String, String>,
    /// The invites the host had emailed to let their address's owner in, each with the role it is
    /// for, by invite id, until one is used or withdrawn or the host removes anyone. That person's
    /// own ask for the room key under it admits them.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    emailed_invites: BTreeMap<String, RoomRole>,
    /// The room's keys after its first, one per key change, newest last: the newest seals.
    /// `key` stays the first one, epoch 0.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub keys: Vec<EpochKey>,
    /// The host's signed announcement of the newest key's epoch, sent to a member whose frames
    /// still come under an older one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub announcement: Option<crate::device::epochs::Announcement>,
    /// The newest epoch each member was told about, so each hears of it once.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    epoch_told: BTreeMap<String, u64>,
    /// Every member's device chain in this room (K2), once the host's app keeps them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chains: Option<crate::device::HostChains>,
    /// A key change under way (K7), until its last step is done.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    key_change: Option<KeyChange>,
    /// The room's key was changed once on a version with epochs (§8): epoch 0 seals nothing.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub migrated: bool,
    /// Devices the last key change couldn't wrap its key to, or held it back from while their
    /// member might have been out, by member and device id.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    key_missed: Vec<(String, String)>,
    /// Devices, by member and device id, whose addition waited for the Keychain until a key
    /// change released it, and whose countersignature the relay doesn't have yet.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    unsent_additions: Vec<(String, String)>,
    /// The host removed someone, or a domain took them out, since the last key change began:
    /// another one is due.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    rekey: bool,
    /// Members the host removed or a domain took out since the last key change began, whose
    /// device chains it ends, also of one let back in meanwhile.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    taken_out: Vec<String>,
    /// People this room's relay has said are let in, kept once the host has device keys: only they
    /// can go missing from its member list (`note_missing`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    listed: Vec<String>,
    /// Those of `listed` the relay's member list no longer had, with when that was noted (Unix
    /// seconds). Until a frame says how they left, or `missing_are_out` settles it, their devices
    /// are sent nothing, also once they are back.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    missing: Vec<(String, u64)>,
    /// The seqs of the relay's take-outs read while the room was frozen. The relay may send those
    /// frames again, and by then a key change may have ended those people's chains.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    outs_read: Vec<u64>,
    /// Links a key change replaced that the relay hasn't retired yet: tried again until it does.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    retire_links: Vec<String>,
    /// The room this one replaced when the host moved the project to another relay: its members
    /// are sent here from there (`Rooms::move_room`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moved_from: Option<MovedFrom>,
    /// The project's name as last kept on the relay (`HostRoom::name_due`), so the web app lists
    /// a project still on this Mac by name. None until it is sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    name_sent: Option<String>,
    /// Each private channel's keys, by channel id and time it was private (`spell_id`,
    /// `HostRoom::channel_keys`).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    channel_keys: BTreeMap<String, ChannelKeys>,
    /// Lines of the thread shared while their private channel wasn't for some of those they were
    /// written for (everyone, for one from while it was open), by place, and who those are: each
    /// goes again once they may read it.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    missed: BTreeMap<usize, BTreeSet<String>>,
    /// What each member was last handed of those keys and of the channels, and when.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    channel_told: BTreeMap<String, Told>,
    /// The members whose Yoke has said it can read private channels (`dm::Sealed::Reads`).
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    channel_readers: BTreeSet<String>,
    /// Those of `channel_readers` whose Yoke said, with that, that it takes no messages for their
    /// own agents (`Reads::asks`). Not the takers: a Yoke before v0.1.36 kept only the readers, so
    /// for one it heard this is unknown.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    ask_refusers: BTreeSet<String>,
    /// The messages to Owners' own agents whose answers haven't come (`owner_asks`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    asked: Vec<owner_asks::Asked>,
    /// Message id → channel, for what the room was sent before each message said its channel
    /// (`Placed`); none until the first round of a Yoke that says it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    placed_before: Option<BTreeMap<String, String>>,
    /// How long the thread was when sharing began: what came before stays the host's. A room saved
    /// before this was kept counts from what it had been sent when it is first set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    shared_from: Option<usize>,
}

/// How many messages sent before that the room's people are told the channel of, newest first, so
/// the list fits in a frame. An older one shows in General for them.
const PLACED_BEFORE_MAX: usize = 1000;

/// A thread event as the room gets it, saying the channel it is in when that isn't General. A
/// private channel's doesn't: the key that opens it says so.
#[derive(Serialize, Deserialize)]
pub struct Placed<E> {
    #[serde(flatten)]
    pub event: E,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
}

/// A private channel's keys. No Debug: it holds them.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ChannelKeys {
    /// One per epoch, oldest first: only the last seals.
    keys: Vec<String>,
    /// The members handed the newest. Removing any of them from the channel starts another.
    holders: Vec<String>,
    /// Once the time these are of is over, and until its lines have gone: a key for each set of
    /// readers wider than the people it was for last, as some lines are for people taken out before
    /// it was over. The keys above also open what was written after that.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    wider: Vec<(BTreeSet<String>, String)>,
}

/// A time a channel was private whose keys are needed.
#[derive(Default)]
struct SpellReaders {
    /// Who it is for, or was for last.
    people: Vec<String>,
    /// The sets of people its lines still to go are for.
    readers: BTreeSet<BTreeSet<String>>,
}

/// Where the keys of the `nth` time `channel` was private are kept: the first time's under the
/// channel's own id.
fn spell_id(channel: &str, nth: usize) -> String {
    match nth {
        0 => channel.into(),
        _ => format!("{channel}@{nth}"),
    }
}

const ROOM_UNREAD: &str = "Yoke can't read who could see earlier messages in this project, so it \
                           didn't change the channel. Quit and reopen Yoke, then try again.";

/// More times than any channel was private: a key numbered past it (`UNKNOWN`) is of no known one.
const MAX_TIMES: usize = 10_000;

/// Which time `channel` was private the keys kept under `id` (`spell_id`) are of, when it is known.
fn nth_of(id: &str, channel: &str) -> Option<usize> {
    match id.strip_prefix(channel)? {
        "" => Some(0),
        nth => (nth.strip_prefix('@')?.parse().ok()).filter(|nth| *nth < MAX_TIMES),
    }
}

/// How many times each channel was private by the keys the room keeps: the next has none yet.
pub(crate) fn keyed(dir: &Path, project: &str) -> crate::bridge::Result<BTreeMap<String, usize>> {
    let room: Option<Room> = crate::store::read_json(&path(dir, project)).map_err(|e| {
        eprintln!("yoke: the keys of private channels can't be read: {e}");
        crate::bridge::BridgeError::Refused(ROOM_UNREAD.into())
    })?;
    let mut times = BTreeMap::new();
    for id in room.iter().flat_map(|r| r.channel_keys.keys()) {
        let channel = id.split('@').next().unwrap_or_default();
        let most: &mut usize = times.entry(channel.to_string()).or_default();
        *most = nth_of(id, channel).map_or(*most, |nth| (nth + 1).max(*most));
    }
    Ok(times)
}

/// The channels and keys handed to one member: a hash of the set, and when.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Told {
    hash: u64,
    at: u64,
}

/// How long before a member is handed their channel keys again: the relay keeps a `dm` a day,
/// and someone offline longer would miss a key handed only once.
pub const CHANNEL_KEYS_RESEND_MS: u64 = 24 * 60 * 60 * 1000;

/// Where a moved project's room was, and whose app moved it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MovedFrom {
    pub relay: String,
    pub room: String,
    /// The host's member id, which `dm` frames from the host's app carry there.
    pub host: String,
    /// When it moved, in milliseconds since the epoch.
    pub at: u64,
    /// The epoch of the project's key then, the newest one people still there know.
    #[serde(default, skip_serializing_if = "is_first")]
    pub epoch: u64,
    /// When each person was last sent on, so the relay's day-long backlog isn't filled again.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub told: BTreeMap<String, u64>,
}

fn is_first(epoch: &u64) -> bool {
    *epoch == 0
}

/// How long the old room keeps sending members on after a move, in milliseconds.
pub const MOVED_FORWARD_MS: u64 = 30 * 24 * 60 * 60 * 1000;
/// How long before someone not yet moved is sent on again: the relay keeps a notice a day.
pub const MOVED_RESEND_MS: u64 = 24 * 60 * 60 * 1000;

/// One of a room's keys after its first. No Debug: it holds the key.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct EpochKey {
    pub epoch: u64,
    pub key: String,
}

impl Room {
    /// This room on `relay` as room `room` under `org`: the same key, members and records, and
    /// none of the old room's invites, which stay on its relay. `host` is the host's member id.
    pub fn moved_to(&self, relay: &str, room: &str, org: &str, host: &str, at: u64) -> Room {
        let mut r = self.clone();
        r.moved_from = Some(MovedFrom {
            relay: self.relay.clone(),
            room: self.room.clone(),
            host: host.into(),
            at,
            epoch: self.newest_epoch(),
            told: BTreeMap::new(),
        });
        r.relay = relay.trim_end_matches('/').into();
        r.room = room.into();
        r.org = org.into();
        r.last_seq = 0;
        r.invites.clear();
        r.links.clear();
        r.invited_by.clear();
        r.key_tokens.clear();
        r.key_asks.clear();
        r.join_invites.clear();
        r.emailed_invites.clear();
        r.revoked_links.clear();
        r.snapshots.clear();
        r.epoch_told.clear();
        r.channel_told.clear();
        // The new relay has recorded no removals: they're sent to it (`resend_removals`).
        r.recorded.clear();
        // Nor has it let anyone in yet: nobody is missing from its member list.
        r.listed.clear();
        // Who was missing from the old one's stays out: no frame will say here how they left.
        r.rekey |= !r.missing.is_empty();
        r.taken_out.extend(r.missing.drain(..).map(|(m, _)| m));
        r.outs_read.clear();
        r.name_sent = None;
        r
    }

    fn newest_epoch(&self) -> u64 {
        self.keys.iter().map(|k| k.epoch).max().unwrap_or(0)
    }

    /// The key the host seals with: the newest epoch's.
    pub fn sealing_key(&self) -> Option<RoomKey> {
        self.key_of(self.newest_epoch())
    }

    fn key_of(&self, epoch: u64) -> Option<RoomKey> {
        if epoch == 0 {
            return RoomKey::decode(&self.key);
        }
        let k = self.keys.iter().find(|k| k.epoch == epoch)?;
        RoomKey::decode(&k.key).map(|r| r.at(epoch))
    }
}

/// Who made or revoked an invite: the host, or a guest let in as an Owner or Team lead (their
/// member id; a secret link's `by_role` says which).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Maker {
    Host,
    Owner(String),
}

/// A guest's pinned ask for the room key. No Debug: the token is its link's.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct KeyAsk {
    pk: String,
    token: String,
}

/// How long a secret link may last, in milliseconds, as the relay takes it: a minute, an hour, a
/// day, a week, 30 days or 365 days. None (no length) keeps it until the host revokes it.
pub const LINK_LASTS: [u64; 6] = [
    60_000,
    3_600_000,
    86_400_000,
    604_800_000,
    2_592_000_000,
    31_536_000_000,
];

/// What the window says for a length the relay doesn't take.
pub const BAD_LASTS: &str =
    "A secret link lasts a minute, an hour, a day, a week, a month, a year, or until it's revoked.";

/// `lasts` when it is one of `LINK_LASTS` or None.
pub fn link_lasts(lasts: Option<u64>) -> Result<Option<u64>, String> {
    match lasts {
        Some(ms) if !LINK_LASTS.contains(&ms) => Err(BAD_LASTS.into()),
        l => Ok(l),
    }
}

/// A length in words, as the room-links log's undo names it.
pub fn lasts_words(lasts: Option<u64>) -> &'static str {
    match lasts {
        None => "never expire",
        Some(60_000) => "last 1 minute",
        Some(3_600_000) => "last 1 hour",
        Some(86_400_000) => "last 1 day",
        Some(604_800_000) => "last 1 week",
        Some(2_592_000_000) => "last 1 month",
        Some(31_536_000_000) => "last 1 year",
        Some(_) => "last a length this Yoke doesn't offer",
    }
}

/// A reusable secret link: anyone who opens it joins as `role`, at once, until the host revokes it
/// or it runs out.
// No Debug: it holds the link's secret.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct SecretLink {
    pub id: String,
    pub role: RoomRole,
    secret: String,
    /// Milliseconds since the epoch.
    pub created: u64,
    /// When it stops letting anyone in, in milliseconds since the epoch; None until it is revoked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires: Option<u64>,
    /// The length last chosen for it (one of `LINK_LASTS`); None for one kept until revoked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lasts: Option<u64>,
    /// Who made it; None for a link made before makers were kept.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<Maker>,
    /// The guest maker's role when they made it; None for the host's own, and for a link made
    /// before roles were kept.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by_role: Option<RoomRole>,
}

impl SecretLink {
    /// Whether it still lets people in at `now`.
    pub fn live(&self, now: u64) -> bool {
        self.expires.is_none_or(|e| e > now)
    }
}

/// How many revoked secret links a room remembers for its invite history.
pub const REVOKED_KEPT: usize = 50;

/// A secret link that was revoked: no secret, only what the invite history shows.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RevokedLink {
    pub id: String,
    pub role: RoomRole,
    pub created: u64,
    /// Who made it; None when unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<Maker>,
    /// When it was revoked; None when this Mac only found it gone (the relay stopped listing it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked: Option<u64>,
    /// Who revoked it; None when it went without this Mac.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_by: Option<Maker>,
}

/// A secret link as the host's window shows it. `url` carries the room key: show it, never log it.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct LinkView {
    pub id: String,
    pub role: RoomRole,
    pub url: String,
    pub created: u64,
    /// How many people are in the room through it, when the relay could say.
    pub joined: Option<u32>,
    /// When it stops letting anyone in; None until it is revoked (and from a host from before
    /// link lengths).
    #[serde(default)]
    pub expires: Option<u64>,
}

// By hand, so the url and the room key in it never reach a log.
impl std::fmt::Debug for LinkView {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LinkView")
            .field("id", &self.id)
            .field("role", &self.role)
            .field("created", &self.created)
            .field("joined", &self.joined)
            .field("expires", &self.expires)
            .finish_non_exhaustive()
    }
}

impl LinkView {
    /// The view with the project's display name in its link, for the join page to show.
    pub fn named(mut self, project: &str) -> Self {
        self.url = invite_link_named(self.url, project);
        self
    }
}

/// An invite as the relay lists it. A relay from before the invite history sends only `id`
/// and `joined`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct RelayInvite {
    pub id: String,
    #[serde(default)]
    pub joined: u32,
    #[serde(default)]
    pub role: RoomRole,
    /// Milliseconds since the epoch; None from a relay that didn't record it.
    #[serde(default)]
    pub created: Option<u64>,
    /// A secret link rather than a single-use invite.
    #[serde(default)]
    pub reusable: bool,
    /// When it stops working; None for a secret link kept until it is revoked.
    #[serde(default)]
    pub expires: Option<u64>,
    /// A single-use invite someone has opened.
    #[serde(default)]
    pub used: bool,
}

/// A member of the room and the invite they last joined through, as the relay lists them.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Joiner {
    pub id: String,
    pub invite: String,
}

/// The relay's invites with who joined through each.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct InviteList {
    pub invites: Vec<RelayInvite>,
    /// Empty from a relay from before the invite history.
    #[serde(default)]
    pub people: Vec<Joiner>,
}

/// A secret link the relay just made: its id, secret, creation time and expiry.
pub type NewLink = (String, String, u64, Option<u64>);

/// The relay's routes for reusable secret links.
pub trait Links {
    /// A new reusable link for `role` that works for `lasts` from now (None: until revoked).
    fn create_link(&self, role: RoomRole, lasts: Option<u64>) -> Result<NewLink, String>;
    /// A new reusable link for `role` that stops at exactly `end`, a time the relay gave another
    /// link. None when that has passed by the relay's clock, so none was made.
    fn create_link_until(&self, role: RoomRole, end: u64) -> Result<Option<NewLink>, String>;
    /// Make the secret link `id` work for `lasts` from now, whether or not it had run out: its
    /// new expiry.
    fn set_lasts(&self, id: &str, lasts: Option<u64>) -> Result<Option<u64>, String>;
    /// Every invite the relay still holds for the room, with who joined through each.
    fn invites(&self) -> Result<InviteList, String>;
}

/// Where an invite stands, for the invite history.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum InviteStatus {
    Active,
    Used,
    Expired,
    Revoked,
}

/// One invite or secret link in the Share dialog's history. Never the link itself.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct InviteView {
    pub id: String,
    pub role: RoomRole,
    /// A reusable secret link; false for a single-use (email) invite.
    pub reusable: bool,
    pub created: Option<u64>,
    pub expires: Option<u64>,
    pub status: InviteStatus,
    /// When it was revoked, for a revoked link.
    pub revoked: Option<u64>,
    /// Who made it; None when unknown. The window names an Owner from the room's members.
    pub by: Option<Maker>,
    /// Who revoked it; None when unknown or it isn't revoked.
    pub revoked_by: Option<Maker>,
    /// The member ids of people in the room who last joined through it; the window names
    /// them from the room's member list as it draws.
    pub people: Vec<String>,
}

/// What the Share dialog shows, from one read of the relay's invites: the live secret
/// links, to copy, and the invite history.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SharingView {
    pub links: Vec<LinkView>,
    pub history: Vec<InviteView>,
}

/// Why a message let through because the project had no agents didn't go: it has some now, so the
/// next one waits for the host as usual.
const AGENTS_CAME: &str = "This project just got its agents. Send your message again.";

/// What someone who asks the agents of a project that has none is told.
const NO_AGENTS_HERE: &str = "This project has no agents yet.";

/// The audit log's words for a message that waits for nobody, since no agent gets it.
const FOR_PEOPLE: &str = "no agents are here, so it goes only to the project's people";

/// What a room needs from the app: the room project's sous and its state.
pub trait Sous {
    /// `message` is the id to send under, chosen beforehand (`channels::place_new`); a new one
    /// when `None`. The other sends take it too.
    fn send(
        &self,
        text: &str,
        context: Option<&str>,
        author: &Author,
        message: Option<String>,
    ) -> Result<Event, Undelivered>;
    fn send_operations(
        &self,
        text: &str,
        author: &Author,
        message: Option<String>,
    ) -> Result<Event, Undelivered> {
        self.send(text, None, author, message)
    }
    /// Whether a message to `cook` (the lead for none) names only people of the project, so it can
    /// go in the chat now with no agent given it.
    fn only_for_people(
        &self,
        _cook: Option<&str>,
        _text: &str,
        _context: Option<&str>,
        _author: &Author,
    ) -> bool {
        false
    }
    /// Put a message in the chat for the people it names, and give it to no agent.
    fn post_to_people(
        &self,
        _text: &str,
        _context: Option<&str>,
        _author: &Author,
        _message: Option<String>,
    ) -> Result<Event, Undelivered> {
        let why = "This project's chat can't be written to here.";
        Err(Undelivered::NotSent(why.into()))
    }
    /// Whether the project has no agents, so a message that names none is only for its people.
    fn without_agents(&self) -> bool {
        false
    }
    /// Keep a message in the chat for the project's people. It never goes to an agent: one that
    /// came since the caller asked `without_agents` stops it.
    fn send_to_people(
        &self,
        text: &str,
        context: Option<&str>,
        author: &Author,
        message: Option<String>,
    ) -> Result<Event, Undelivered> {
        let _ = (text, context, author, message);
        Err(Undelivered::NotSent(AGENTS_CAME.into()))
    }
    /// How message `id` stands when it is in the thread: there, it isn't sent again under another id.
    fn fate(&self, _id: &str) -> Option<Fate> {
        None
    }
    /// Whether message `id` went to its agent, or may have; `None` while that isn't known.
    fn sent_yet(&self, _id: &str) -> Option<bool> {
        None
    }
    /// The agent `send` goes to in place of the Concierge, when the host chose one as Front desk.
    fn front_desk(&self) -> Option<String> {
        None
    }
    /// The project's name as the host sees it; None when it can't be read.
    fn project_name(&self) -> Option<String> {
        None
    }
    /// What runs `cook` (`claude`, `codex`; `sous` is the Concierge), as its kitchen says; None
    /// when that can't be read.
    fn backend_of(&self, _cook: &str) -> Option<String> {
        None
    }
    /// Whether `cook` is one of the project's agents (`sous` is the Concierge); None when that
    /// can't be read.
    fn has_agent(&self, _cook: &str) -> Option<bool> {
        None
    }
    /// The host's local day, `YYYY-MM-DD`, that requests from other people are counted by.
    fn today(&self) -> String {
        crate::request_cap::today()
    }
    /// Keep `line` of an exchange with an Owner's own agent (an [`Event::Bot`]) in the thread.
    fn record_line(&self, line: &Event) -> Result<(), String> {
        let _ = line;
        Err("This project's chat can't be written to here.".into())
    }
    /// The room's thread after collecting replies.
    fn thread(&self) -> Result<Vec<Event>, String>;
    /// Whether the project moved to its server, which then carries its chat
    /// (`project_chat`): the room shares none of its thread, so there is one copy of it.
    fn on_server(&self) -> bool {
        false
    }
    fn beads(&self) -> Result<serde_json::Value, String>;
    /// `send` to `cook`, one of the project's agents other than its Concierge.
    fn send_to(
        &self,
        cook: &str,
        text: &str,
        context: Option<&str>,
        author: &Author,
        message: Option<String>,
    ) -> Result<Event, Undelivered> {
        let _ = (text, context, author, message);
        Err(Undelivered::NotSent(format!(
            "{cook} can't be asked by name here"
        )))
    }
    /// The agents snapshot. `beads`: the ids of the beads read just before it, so a busy
    /// agent's ticket can name its task by one of them.
    fn agents(&self, beads: &BTreeSet<String>) -> Result<serde_json::Value, String>;
    fn registry(&self) -> Option<crate::registry::Registry> {
        None
    }
    /// Whom the beads concern; None when that can't be read.
    fn picks(&self) -> Option<Picks> {
        None
    }
    /// For each of `tasks`, the chat messages its plain comments cite (`task_changes::asked_in`),
    /// or None when they can't be read, so it is read again at a later look.
    fn asks(&self, tasks: &[String]) -> BTreeMap<String, Option<Vec<String>>> {
        (tasks.iter())
            .map(|id| (id.clone(), Some(Vec::new())))
            .collect()
    }
    /// The host's name and its Accountable picks (bead id → person), sent with the beads so
    /// guests see who is Accountable; None when they can't be read.
    fn accountable(&self) -> Option<(String, BTreeMap<String, Entry>)> {
        None
    }
    /// The host's name as Yoke stores it, which Accountable picks are matched by. On the host's
    /// messages people see the one from `shared_host`.
    fn host_name(&self) -> String {
        String::new()
    }
    /// Make the member `id`, or with none whoever is called `name`, Accountable for `bead` as
    /// `by` (no id and an empty name: back to the default), both checked against `choices`, if
    /// the task is still as `expect` says.
    #[allow(clippy::too_many_arguments)]
    fn set_accountable(
        &self,
        _bead: &str,
        _name: &str,
        _id: Option<&str>,
        _by: &str,
        _choices: &[Entry],
        _expect: crate::accountable::Expect,
    ) -> Result<crate::accountable::Changed, String> {
        Err("The owner's Yoke can't change who is Accountable".into())
    }
    /// Answer `ask` about the project's links to the host's others, for the Owner with member id
    /// `member`, called `name`, whose role here the room has just checked.
    fn project_links(
        &self,
        _ask: &OwnerAsk,
        _member: &str,
        _name: &str,
    ) -> Result<serde_json::Value, String> {
        Err("The owner's Yoke can't link projects".into())
    }
    /// `text` typed into `cook`'s live session for `author`, with the host's checks.
    fn steer(
        &self,
        _cook: &str,
        _text: &str,
        _author: &Author,
        _message: Option<String>,
    ) -> Result<Event, Undelivered> {
        Err(Undelivered::NotSent(
            "The owner's Yoke can't steer agents".into(),
        ))
    }
    /// Cancel unanswered `message` if room member `member` sent it, as the host's own cancel does.
    fn cancel(&self, _message: &str, _member: &str) -> Result<(), String> {
        Err("The project owner's Yoke can't cancel messages".into())
    }
    /// A new `backend` agent called `name`, started in the project's folder on the host's Mac
    /// under the host's own agent login, as the host's Add agents starts one. Whether the asker
    /// may is the room's check, made before this.
    fn hire(&self, _name: &str, _backend: &str) -> Result<(), String> {
        Err("The owner's Yoke can't add agents".into())
    }
    /// `hire`, then `done` with how it went: off the room's thread where this sous can, so a
    /// slow start doesn't hold up the room's other frames, and only while `permit` lasts. Here it
    /// runs in place.
    fn hire_then(&self, name: &str, backend: &str, _permit: HirePermit, done: HireDone) {
        done(self.hire(name, backend))
    }
    /// Read or change the project's GitHub merge queue for `by`, answered at once with what is
    /// known. Whether they may is the room's check, made before this.
    fn merge_queue(
        &self,
        _act: crate::merge_queue::Act,
        _by: &crate::merge_queue::Asker,
    ) -> Result<crate::merge_queue::View, String> {
        Err("This project's Yoke can't show its merge queue right now".into())
    }

    /// Whether the Mac that runs the project's agents has room for one more, told to `done`: off
    /// the room's thread where this sous can.
    fn room_then(&self, done: RoomDone) {
        done(Ok(()))
    }
    /// The latest pictures of the `only` agents, but for those `have` names, then `done` with them: off the
    /// room's thread where this sous can, as their Mac can be slow to answer. Here there are none.
    fn pictures_then(
        &self,
        _have: BTreeMap<String, String>,
        _only: BTreeSet<String>,
        done: PicturesDone,
    ) {
        done(Ok(Vec::new()))
    }
    /// The project's jobs, sent with the agents so everyone in the room sees them; None when
    /// they can't be read.
    fn jobs(&self) -> Option<crate::jobs::View> {
        None
    }
    /// Save `after` as `job` (None: undo its last change) as `by`, if it has had `expect`
    /// changes. Whether `by` may is the room's check, made before this.
    fn set_job(
        &self,
        _job: &str,
        _after: Option<crate::jobs::Job>,
        _by: &str,
        _expect: usize,
    ) -> Result<crate::jobs::View, String> {
        Err("The owner's Yoke can't change jobs".into())
    }
}

/// Where someone's request to join stands: waiting on the host, dismissed, or answered with an
/// invite.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum JoinStatus {
    Open,
    Dismissed,
    Invited,
}

/// Someone signed in who asked, from one of the project's shared items, to join it, as the
/// relay lists them: their Clerk id, name, email and photo, and the shared item they asked from.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JoinRequest {
    pub member: String,
    pub name: String,
    pub email: String,
    #[serde(default)]
    pub photo: Option<String>,
    pub share: String,
    pub status: JoinStatus,
    pub created: u64,
    /// The host removed them before.
    #[serde(default)]
    pub returning: bool,
}

/// The invite Admit on a request to join made, not sent yet.
#[derive(Debug)]
pub struct RequesterInvite {
    pub id: String,
    pub link: String,
    /// Who asked to join: where the invite goes.
    pub email: String,
    /// The relay said it can email this invite.
    pub emails: bool,
}

/// The relay's host-only routes. Removing a member or invite that is already
/// gone succeeds.
pub trait Members {
    fn list(&self) -> Result<Vec<Member>, String>;
    fn admit(&self, member: &str) -> Result<(), String>;
    /// Remove a member: true once the relay says it recorded the removal. False from a relay that
    /// doesn't say, which lost it if the person had just left their waiting request.
    fn revoke(&self, member: &str) -> Result<bool, String>;
    /// Withdraw an invite on the relay: true when the relay says it was already gone (someone
    /// else revoked it, or an earlier try went through but its answer was lost).
    fn drop_invite(&self, invite: &str) -> Result<bool, String>;
    /// A new single-use invite for `role`: its id and secret.
    fn invite(&self, role: RoomRole) -> Result<(String, String), String>;
    /// The requests to join from shared items, oldest first; none from a relay without them.
    fn join_requests(&self) -> Result<Vec<JoinRequest>, String> {
        Ok(Vec::new())
    }
    /// Set where `member`'s request to join stands.
    fn set_join_request(&self, _member: &str, _status: JoinStatus) -> Result<(), String> {
        Err(NO_JOIN_REQUESTS.into())
    }
    /// The same relay's secret-link routes, where it has them.
    fn links(&self) -> Option<&dyn Links> {
        None
    }
    /// The same relay's key-row and epoch routes, where it has them.
    fn keys(&self) -> Option<&dyn KeyRelay> {
        None
    }
    /// Have the relay keep `name` as the project's name, so the web app can list it by name: true
    /// once it does, false when it refused for good (a relay without the route, or not the room's
    /// creator). An error is worth trying again.
    fn set_name(&self, _name: &str) -> Result<bool, String> {
        Ok(false)
    }
    /// The room's socket connected again: the reads above open a new connection to the relay
    /// instead of trusting the one kept from before, which a network change may have dropped.
    fn fresh_connection(&self) {}
    /// Whether anyone let in is connected to the room now, by the relay's member list. An error
    /// when it can't say, as from a relay whose list doesn't say who is connected.
    fn online(&self) -> Result<bool, String> {
        Err("this relay doesn't say who is connected".into())
    }
}

/// How a `send` body's `to` starts when its channel was private as it was written (`to_people`).
/// There because a host's Yoke that doesn't know this ignores `to`, where it would refuse a
/// message with a new field.
const TO_CHANNEL_PEOPLE: &str = "channel_people";

/// The `to` of a message written in a private channel, whose newest key its writer had was `key`:
/// each time a channel is private has its own keys, so it tells the host which time that was. Only
/// a short hash of the key goes.
pub fn to_people(key: Option<&str>) -> String {
    let key = key.map(|k| {
        let hash = crate::audit::hash(k);
        format!(":{}", &hash["sha256:".len()..][..16])
    });
    format!("{TO_CHANNEL_PEOPLE}{}", key.unwrap_or_default())
}

/// The one time `channel` was private, if there was only one and that can be read. The first of its
/// `keys` tells of a time that a Yoke which kept no record of it had it private.
fn only_spell(
    dir: &Path,
    project: &str,
    keys: &BTreeMap<String, ChannelKeys>,
    channel: &str,
) -> Option<usize> {
    crate::channels::only_spell(
        dir,
        project,
        channel,
        keys.contains_key(&spell_id(channel, 0)),
    )
}

/// The longest `Held::drew`: two numbers and a colon take at most 33 characters.
const DREW_MAX: usize = 40;

/// What a guest may put in a `send` body. `to`, unless it is `to_people`'s, `role` and
/// `author` are read and ignored: a room is bound to its project, and who sent it is the relay's
/// to say (D14). `cook` names one of the project's agents, which the host checks;
/// without it the message goes to the Concierge. Anything else refuses the message.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GuestSend {
    text: String,
    #[serde(default)]
    context: Option<String>,
    #[serde(default)]
    canvas: Option<CanvasRef>,
    #[serde(default)]
    cook: Option<String>,
    /// The channel it is sent in, which the host checks they can read; none for General.
    #[serde(default)]
    channel: Option<String>,
    /// An Owner's own agent it is for, in place of the project's agents.
    #[serde(default)]
    agent: Option<OwnerAgentRef>,
    /// Beside `canvas`, `Held::drew`; read and ignored otherwise.
    #[serde(default)]
    id: Option<serde_json::Value>,
    #[serde(default)]
    to: Option<serde_json::Value>,
    #[serde(default, rename = "role")]
    _role: Option<IgnoredAny>,
    #[serde(default, rename = "author")]
    _author: Option<IgnoredAny>,
}

/// What an Owner guest asks the host's app to do for them. The host's app does it with its own
/// sign-in, so the relay's invite and member routes stay the host's alone.
///
/// Every ask here is safe to repeat, so when the host doesn't answer in time the guest
/// (`GuestRoom::ask_host`) says "try again". The host may still have done the ask after the
/// guest gave up. An ask that acts and isn't safe to repeat (typing into an agent, sending
/// something) must either map that timeout to "it may have gone through; check before trying
/// again", or carry a client id the host uses to skip a repeat.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "do", rename_all = "snake_case", deny_unknown_fields)]
pub enum OwnerAsk {
    /// A single-use invite link for someone who joins as `role`.
    Invite {
        role: RoomRole,
    },
    Admit {
        member: String,
    },
    Remove {
        member: String,
    },
    /// The room's members as the host knows them.
    Members,
    /// The host's reusable secret link for `role`, made if there is no live one yet, working for
    /// `lasts` (one of `LINK_LASTS`) when made; none keeps it until it is revoked.
    Link {
        role: RoomRole,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        lasts: Option<u64>,
    },
    /// The host's reusable secret links.
    Links,
    /// Revoke one of the host's secret links, by its id in the host's list.
    RevokeLink {
        link: String,
    },
    /// Type `text` into `cook`'s live session now, mid-task, as the host's own steer does.
    Steer {
        cook: String,
        text: String,
        /// The channel it is said in; none for General.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        channel: Option<String>,
    },
    /// Cancel `message`, which the asker sent: its id in the thread while no agent has answered
    /// it, or the id it was sent under while it waits for the host's Approve. An Owner's or a
    /// Collaborator's; cancelling it again changes nothing.
    Cancel {
        message: String,
    },
    /// Make `name` Accountable for `bead` (empty: back to the default). An Owner's or a
    /// Collaborator's, unlike the rest; setting the same name twice changes nothing.
    Accountable {
        bead: String,
        name: String,
        /// Change it only if the task's choice is still this ("" for the default): what the
        /// asker's window showed. A guest from before this field sends none, and is answered
        /// as it expects (`Answer::Accountable`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expect: Option<String>,
        /// An Undo's: how many changes the task had after the change it undoes.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        version: Option<usize>,
        /// The member id of who is picked, so two who share a name are told apart. A guest from
        /// before ids sends none, and the host goes by `name`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        member: Option<String>,
        /// The member id of who the asker's window showed, with `expect`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expect_member: Option<String>,
    },
    /// Save `after` as the project's `job`, or with none, undo the job's last change, if the
    /// job has had `expect` changes. An Owner's, like every ask but Accountable.
    Jobs {
        job: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after: Option<Box<crate::jobs::Job>>,
        expect: usize,
    },
    /// Add a `backend` agent called `name` to the project, on the host's Mac. Not safe to
    /// repeat blindly: an unanswered one may have started the agent (a second ask for the same
    /// name is refused as taken).
    Hire {
        name: String,
        backend: String,
    },
    /// Offer the asker's own agent `name`, a `runtime` agent on their Mac, to the project. The
    /// host is asked only about one they removed; one already in is answered at once.
    OfferAgent {
        name: String,
        runtime: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mac: Option<crate::agent_mac::Mac>,
        /// Its prior scoped id, only when this Mac followed that project's move.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        previous_mac: Option<String>,
        /// Refresh only a joined agent's location; never join or hold an agent again.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        location_only: bool,
    },
    /// Take back the asker's agent `name`: a waiting offer is dropped, an approved agent removed.
    WithdrawAgent {
        name: String,
    },
    /// Put the asker in public channel `channel`. Anyone's who is let in; the relay carries no
    /// ask of a Viewer's, whose window sends `library_room::Ask::Channel` instead. Everyone can
    /// read a public one either way.
    JoinChannel {
        channel: String,
    },
    /// Take the asker out of public channel `channel`: the undo of `JoinChannel`.
    LeaveChannel {
        channel: String,
    },
    /// The project's links to the host's other projects, as an Owner may see them.
    ProjectLinks,
    /// Let the project's agents read `source`, another of the host's projects, where the asker is
    /// an Owner too. The answer to any that isn't allowed is the same, whether or not it exists.
    LinkProject {
        source: String,
    },
    /// Remove the project's link `id`, whichever way it goes.
    UnlinkProject {
        id: String,
    },
}

/// Told how an Owner's new agent's start went.
pub type HireDone = Box<dyn FnOnce(Result<(), String>) + Send>;

/// Told whether there is room for another agent, or why not.
pub type RoomDone = HireDone;

/// Whether an Owner's new agent may still be added, asked again just before it is.
pub struct HirePermit(std::sync::Weak<hires::Permit>);

/// An Owner's ask's line in `room-owner-actions.jsonl`, before it is known how it went.
struct OwnerLog {
    dir: PathBuf,
    project: String,
    by: String,
    name: Option<String>,
    ask: OwnerAsk,
}

impl OwnerLog {
    fn write(&self, done: &Result<Answer, String>) {
        if matches!(
            self.ask,
            OwnerAsk::OfferAgent {
                location_only: true,
                ..
            }
        ) {
            return;
        }
        let mut line = serde_json::json!({
            "at": crate::chat::now_ms(),
            "project": self.project,
            "by": self.by,
            "name": self.name,
            "ask": self.ask,
            "error": done.as_ref().err(),
        });
        if let Ok(Answer::Hired(cook)) = done {
            line["undo"] = format!("retire {cook}").into();
        }
        if let Ok(Answer::AgentJoined(agent)) = done {
            line["undo"] = format!("remove the agent {agent}").into();
        }
        self.append(line);
    }

    fn location(&self, before: Option<crate::agent_mac::Mac>) {
        self.append(serde_json::json!({
            "at": crate::chat::now_ms(), "project": self.project,
            "by": self.by, "name": self.name, "do": "agent_mac",
            "ask": self.ask, "before": before,
        }));
    }

    fn append(&self, line: serde_json::Value) {
        let write = || -> io::Result<()> {
            let mut f = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(self.dir.join("room-owner-actions.jsonl"))?;
            io::Write::write_all(&mut f, format!("{line}\n").as_bytes())
        };
        if let Err(e) = write() {
            eprintln!("yoke: logging an Owner's ask: {e}");
        }
    }
}

/// Where an Owner's new agent's start reports. Its line is logged, with Retire as the undo, as
/// soon as the start finishes, on whichever thread it ran, so an agent Yoke started is logged
/// even if Yoke quits before the room answers. One dropped unfinished (its thread panicked, or
/// never ran) is answered as not started rather than left waiting.
struct Started {
    log: Option<OwnerLog>,
    name: String,
    slot: std::sync::Arc<std::sync::Mutex<Option<Result<(), String>>>>,
    set: bool,
}

impl Started {
    fn finish(mut self, done: Result<(), String>) {
        self.set_to(done);
    }

    fn set_to(&mut self, done: Result<(), String>) {
        if std::mem::replace(&mut self.set, true) {
            return;
        }
        if let Some(log) = &self.log {
            log.write(&done.clone().map(|()| Answer::Hired(self.name.clone())));
        }
        *self.slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(done);
    }
}

impl Drop for Started {
    fn drop(&mut self) {
        self.set_to(Err(HIRE_LOST.into()));
    }
}

/// Takes the agents' latest pictures once they are read.
pub type PicturesDone =
    Box<dyn FnOnce(Result<Vec<crate::progress_pictures::Picture>, String>) + Send>;

/// An Owner's ask for the agents' latest pictures, until they are read.
struct PicturesAsk {
    member: String,
    req: String,
    addressed: bool,
    read: std::sync::mpsc::Receiver<Result<Vec<crate::progress_pictures::Picture>, String>>,
}

/// An Owner's new agent being started, until its ask is answered.
struct Hiring {
    member: String,
    id: String,
    reply: RoomKey,
    name: String,
    /// Set by the start once it has finished, on whichever thread it ran.
    outcome: std::sync::Arc<std::sync::Mutex<Option<Result<(), String>>>>,
    since: std::time::Instant,
    permit: std::sync::Arc<hires::Permit>,
    /// It ran out of `hires::PATIENCE`: the host was told, and the next one may start.
    late: bool,
    /// Nobody approved it, so the host's window lists it once it has started, also when whoever
    /// asked has left by then.
    unasked: bool,
    /// Who asked, as the host knew them then.
    who: String,
}

/// An Owner's ask, as a `send` body. Every guest holds the room key, so the answer (an invite
/// link, say) is sealed again with `reply`, a key only the asking guest and the host know.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GuestAsk {
    pub ask: OwnerAsk,
    pub reply: String,
}

/// The host's answer to an Owner's ask, sealed with the ask's reply key.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Answer {
    Link(String),
    Members(Vec<Member>),
    /// The host's secret links: each url carries the room key.
    Links(Vec<LinkView>),
    /// The steer as the host recorded it in the thread.
    Steered(Box<Event>),
    /// The message is cancelled; the thread's `cancelled` line reaches the room as usual.
    Cancelled,
    /// The host's Accountable picks after a change: what a host from before `AccountableChange`
    /// answers, and what a host answers a guest from before it.
    Accountable(BTreeMap<String, String>),
    /// The task's Accountable choice before and after the change: the same when nothing changed.
    AccountableChange {
        bead: String,
        before: Option<String>,
        after: Option<String>,
        /// How many changes the task has had: what an Undo of this change expects.
        #[serde(default)]
        version: usize,
        /// The member ids of `before` and `after`, for one picked by id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        before_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after_id: Option<String>,
    },
    /// The project's jobs after an Owner's change.
    Jobs(Box<crate::jobs::View>),
    /// The agent the host's app started for an Owner, by name.
    Hired(String),
    /// An Owner's own agent the host approved to join, by name.
    AgentJoined(String),
    /// An Owner's own agent taken back, by name.
    AgentWithdrawn(String),
    /// Whether the asker is in `channel` after joining or leaving it.
    Channel {
        channel: String,
        joined: bool,
    },
    /// The project's links after the ask (`project_links::ProjectLinks::view`).
    ProjectLinks(serde_json::Value),
}

/// The frame kind an answer is sealed as, inside its `answered` ack.
pub const ANSWER: &str = "answer";
/// How a `send` body that is no message is refused; a host that predates asks says it of one.
pub const NOT_A_MESSAGE: &str = "not a message";
/// Why the host turns down an ask that waited in the relay while the host's app was away.
pub const ASK_MISSED: &str = "The owner's Yoke was away when you asked; try again";
/// Why the host turns down an ask when the relay can't say what the asker may do.
pub const ROLE_UNCHECKED: &str = "The owner's Yoke couldn't check your role right now; try again";
/// Why the host turns down an Admit or Remove for someone not in the project.
pub const NOT_IN_ROOM: &str = "They aren't in this project";
/// An Owner's Admit for someone the host removed: only the host lets them back.
pub const HOST_READMITS: &str = "Only the owner can let back in someone they removed";
/// Why the host turns down a link revoke for an id that isn't one of its links.
pub const NOT_A_LINK: &str = "That isn't one of this project's secret links";
/// Why the host turns down a link ask when its relay can't make links.
pub const NO_LINKS: &str = "The owner's Yoke can't make secret links right now";
/// A relay that keeps no requests to join, asked to change one.
pub const NO_JOIN_REQUESTS: &str = "This sharing service doesn't take requests to join yet.";
/// A request to join that the relay no longer has: they joined, or it is over 30 days old.
pub const NO_REQUEST: &str = "That request to join is gone: they may have joined already.";
/// Undo of Admit on a request to join, once they used the invite and are in the room's list.
pub const REQUESTER_JOINED: &str = "They've used the invite already. Remove takes them out.";

/// Why the host turns down an invite, link, admit, remove or members ask from anyone but an
/// admitted Owner or Team lead.
pub const OWNERS_ONLY: &str =
    "Only an Admin or Team lead who has been let in can invite, admit or remove people";
/// Why the host turns down revoking a secret link from anyone but an admitted Owner.
pub const OWNERS_REVOKE: &str = "Only an Admin or Team lead who has been let in can revoke a link";
/// Why the host turns down a Team lead's revoke of a link a Team lead didn't make.
pub const LEAD_REVOKES: &str = "A Team lead can revoke only a link a Team lead made";
/// Why the host turns down a Team lead's invite or link for an Owner.
pub const LEAD_INVITES: &str = "A Team lead can invite people as Team lead, Collaborator or Viewer";
/// Why the host turns down a Team lead's removal of an Owner.
pub const LEAD_REMOVES: &str = "A Team lead can't remove an Admin";
/// Why the host turns down a Team lead's Admit of someone invited as an Owner.
pub const LEAD_ADMITS: &str = "A Team lead can't let in someone invited as an Admin";
/// Why the host turns down any other ask from anyone but an admitted Owner.
pub const OWNERS_ASK: &str = "Only an Admin who has been let in can do that";
/// Why the host turns down a steer from anyone but an admitted Owner.
pub const OWNERS_STEER: &str = "Only an Admin who has been let in can steer an agent";
/// Why the host turns down a new agent from anyone but an admitted Owner.
pub const OWNERS_HIRE: &str = "Only an Admin who has been let in can add agents";
/// Why the host turns down a new agent's name.
pub const AGENT_NAME: &str = "A name is letters, digits, - or _, with no spaces";
/// The runtimes an Owner can add an agent on, as the host's Add agents offers them.
const HIRE_RUNTIMES: [&str; 2] = ["claude", "codex"];
/// The kinds of agent an Owner can bring from their own Mac.
pub const OWNER_RUNTIMES: [&str; 5] = ["claude", "codex", "gemini", "antigravity", "grok"];
/// Why the host turns down an offered agent from anyone but an admitted Owner.
pub const OWNERS_OFFER: &str = "Only an Admin who has been let in can bring their own agents";
/// Why the host turns down an offered agent of a kind it doesn't know.
pub const NOT_AN_AGENT_KIND: &str =
    "Admins can bring Claude Code, Codex, Gemini, Antigravity and Grok agents";
/// Why the host turns down a second offer of an agent already waiting for Approve.
pub const OFFER_WAITING: &str = "That agent is already waiting for the owner's Approve";
/// Why the host turns down an offered agent while everything is stopped.
pub const OFFER_STOPPED: &str = "The owner's Yoke is stopped; offer the agent again after Resume";
/// Why the host's Remove of an Owner's agent didn't go: it is no longer one of theirs here.
pub const NOT_OWNER_AGENT: &str = "That agent is no longer in the project";
/// Why the host's Remove of an Owner's agent didn't go: everything is stopped.
pub const REMOVE_STOPPED: &str = "Everything is stopped; remove the agent after Resume";
/// Why the host turns down taking back an agent the asker hasn't offered.
pub const NO_OFFERED_AGENT: &str = "You haven't offered an agent by that name";
/// Why the host turns down an offered agent named as the Concierge is.
pub const AGENT_NAME_RESERVED: &str = "That name is the Concierge's; pick another for your agent";
/// Why the host turns down a new or offered agent named "help".
pub const AGENT_NAME_HELP: &str = "That name is used by Yoke's Help; pick another for your agent";
/// How many of one Owner's offers may wait for the host's Approve at once.
const OFFERS_WAITING_MAX: usize = 20;
/// Why the host turns down an offer past `OFFERS_WAITING_MAX`.
pub const OFFERS_WAITING_FULL: &str =
    "Too many of your agents wait for the owner's Approve; offer more once the owner answers";
/// How many of one Owner's agents may be in the project at once, since each joins unasked.
const OWNER_AGENTS_MAX: usize = 50;
/// Why the host turns down an agent past `OWNER_AGENTS_MAX`.
pub const OWNER_AGENTS_FULL: &str =
    "You already have 50 agents in this project; withdraw one to bring another";
/// How a waiting offer the Owner took back is answered.
pub const OFFER_WITHDRAWN: &str = "You took that agent back";
/// Why the host turns down a new agent on any other runtime.
pub const NOT_A_RUNTIME: &str = "Admins can add Claude and Codex agents";
/// Why the host turns down a change of the project's jobs from anyone but an admitted Owner.
pub const OWNERS_JOBS: &str = "Only an Admin who has been let in can change the project's jobs";
/// Why the host turns down an Accountable change from anyone but an admitted Owner or Collaborator.
pub const ACCOUNTABLE_ROLE: &str =
    "Only an Admin or Collaborator who has been let in can change who is Accountable";
/// Why the host turns down an Accountable change for a task not in its task list.
pub const NOT_A_TASK: &str = "That task isn't in the owner's task list";
/// Why the host turns down an Accountable change while it holds no task list (none read yet,
/// or the last read failed).
pub const NO_TASKS_YET: &str = "The owner's Yoke can't read its task list right now; try again";
/// Why the host turns down a cancel from anyone but an admitted Owner or Collaborator.
pub const CANCEL_ROLE: &str =
    "Only an Admin or Collaborator who has been let in can cancel a message";
/// What a guest is told when their request couldn't be entered in the project's audit log.
const NOT_LOGGED: &str =
    "The owner's Yoke couldn't record this in the project's audit log, so it didn't go to the agent. Send it again";
/// Why Approve sent nothing.
const APPROVAL_NOT_LOGGED: &str =
    "Yoke couldn't write the approval to this project's audit log, so the message wasn't sent. It's still waiting; try again";
/// Why Deny did nothing.
const DENIAL_NOT_LOGGED: &str =
    "Yoke couldn't write the denial to this project's audit log, so the message is still waiting. Try again";
/// Why a sender's cancel of their waiting message did nothing.
const CANCEL_NOT_LOGGED: &str =
    "Yoke couldn't write your cancel to this project's audit log, so the message is still waiting. Try again";
/// Why the host turns down a steer while it approves guests' messages first.
pub const STEER_HELD: &str =
    "The owner approves each request to their agents first, so a steer can't go. Send it as a message instead";
/// Why a message can't go in the channel it names. None of them names it or its agents: an ack
/// reaches everyone let in.
pub const CHANNEL_GONE: &str = "That channel is gone. Choose another one.";
const NOT_IN_PROJECT: &str = "You aren't in this project any more.";
/// For a message whose private channel was opened, or is for others, since it was written, when the
/// host can't tell who may read it, or its writer isn't one of them.
pub const WRITTEN_PRIVATE: &str =
    "This may have been written while its channel was private for other people than now, so it didn't go. Send it again if everyone in the channel may read it.";
const CHANNEL_AGENTS: &str =
    "That agent can't be asked in this channel. Write to one that is in it, or send this in General.";
/// Why the host turns down joining or leaving a channel from anyone it hasn't let in.
pub const CHANNEL_JOIN_ROLE: &str = "Only someone who has been let in can join or leave a channel";
/// The longest channel id a join or a leave may name: twice what one is.
const CHANNEL_ID_MAX: usize = 64;
/// Why joining or leaving a channel changed nothing.
const CHANNEL_JOIN_FAILED: &str =
    "The owner's Yoke couldn't change who is in that channel. Try again";
const CHANNELS_UNREAD: &str =
    "The owner's Yoke couldn't read this project's channels, so the message didn't go. Try again.";
/// An Owner's new agent under a name another one waiting for the host's Approve holds.
pub const HIRE_NAME_WAITING: &str =
    "A new agent with that name was already asked for and hasn't started yet. Choose another name";
/// An Owner's new agent whose start ended without saying how it went.
pub const HIRE_LOST: &str = "The owner's Mac couldn't start the agent. Try again";
/// What a guest is told when the host denies their message.
pub const DECLINED: &str = "the owner declined it";
/// What the host's app sends for `DECLINED`: released apps recognise a decline by these words.
pub const DECLINED_SENT: &str = "the host declined it";
/// Deny on a message that isn't held any more.
const NO_LONGER_WAITING: &str = "That message is no longer waiting.";
/// What a guest's window shows of a held message they cancelled, if it missed the answer.
pub const WITHDRAWN: &str = "you cancelled it";

pub struct HostRoom {
    pub room: Room,
    key: RoomKey,
    path: PathBuf,
    /// Closed by the host: nothing more is handled, sent or saved.
    closed: bool,
    /// The relay said the host is no longer in the room's organization (4004): not reconnected
    /// until Yoke starts again, but kept, so rejoining the organization opens it again.
    cut_off: bool,
    /// The members the relay's list, read on this connection, doesn't have as let in. None until
    /// one is read, and again once a change to who is in may have been missed.
    unlisted: Option<Vec<String>>,
    /// Up to when the relay is known to have told us every change to who is in
    /// (`crate::yoked::work::clock`).
    confirmed: u64,
    /// The project's bead ids from the last beads snapshot: a guest may draw on these canvases only.
    beads: Option<std::collections::HashSet<String>>,
    /// The bead ids the last beads snapshot carried, after fitting it to a frame: what guests
    /// can see, and so the only tasks whose Accountable a guest may change.
    shared: Option<BTreeSet<String>>,
    /// The last beads and agents snapshots sent, as the front line reads them.
    sent_tasks: Option<(u64, Sent<Tasks>)>,
    sent_agents: Option<(u64, Sent<Agents>)>,
    /// Canvas parts from guests, until the window takes them.
    canvas: Vec<Incoming>,
    /// Told when a canvas part or cursor arrives.
    on_canvas: Option<CanvasNotify>,
    /// Each guest's newest cursor, until the window takes them.
    cursors: Vec<Seen>,
    /// When each guest's last cursor was taken in, and whether it was on a canvas.
    cursor_at: std::collections::HashMap<String, (std::time::Instant, bool)>,
    /// The room's newest `seq` when this connection's `hello` came: frames up to it are the
    /// backlog of what was sent while the host's app wasn't reading.
    /// None until a `hello` names it: then everything counts as backlog. The relay sends
    /// `hello` before a connection's replay, so it always comes first.
    backlog_until: Option<u64>,
    /// The messages to Owners' own agents sent on this connection.
    asks_sent: BTreeSet<String>,
    /// How many removals, Admits, returnees' leaves and new members this app has seen since it
    /// opened the room: a member list read without the room held counts someone as back only if
    /// none came in between.
    changes: u64,
    /// People let in whose leave came while the member list couldn't be read: until a list
    /// read with no removal racing it says whether they are still in, their messages wait.
    unchecked_leaves: Vec<String>,
    /// The devices a key change had sent rows to before this connection, when it ended as the
    /// connection began: the relay's word of who left before that, which drops their rows, comes
    /// after.
    sent_before: Vec<(String, String)>,
    /// People `drop_waiting_not_in` took out this session. The relay's frame saying they left with
    /// their sharing domain comes after its list, and names only their id.
    dropped_waiting: Vec<Member>,
    /// The Sends to agents handed to the window, by member and message id, and when.
    offered: std::collections::HashMap<(String, String), std::time::Instant>,
    /// Places in the day of requests that never went, given back by the next save that works:
    /// earlier, a quit would leave the request on disk, to be given back again or sent uncounted.
    owed: std::cell::RefCell<Vec<Spent>>,
    /// The app's data folder, which holds the project's Library.
    store_dir: PathBuf,
    /// Guests' Library asks, until their last part is in.
    library_in: crate::library_room::Assembler,
    /// The connected relay advertised private delivery in its hello.
    library_unicast: bool,
    pub(crate) registry_supported: bool,
    /// The folder of the Memory the host's app answers an Owner's ask from: the signed-in
    /// person's, as Memory itself reads it.
    memory_dir: fn(&Path) -> Result<PathBuf, String>,
    check_ins: check_ins::CheckIns,
    /// Answers about check-ins that changed nothing the host's window shows: `pictures_read` sends
    /// them, as what `on_frame` returns has the window read the room again.
    quiet: Vec<Frame>,
    /// How many more Library parts each guest may send now.
    library_budget: std::collections::HashMap<String, crate::library_room::Budget>,
    /// What each may still spend on joining and leaving channels.
    channel_budget: std::collections::HashMap<String, crate::library_room::Budget>,
    /// The host's own member id, as the relay's hello named it: who its direct messages are from.
    me: Option<String>,
    /// The connected relay said it carries direct messages.
    dm_relay: bool,
    /// The connected relay said it carries private channels' frames.
    channel_relay: bool,
    /// The requests to join from shared items, as the relay last listed them. Never kept.
    requests: Vec<JoinRequest>,
    /// How many answers to requests to join this app has given since it opened the room: a list
    /// read without the room held is taken in only if none came in between.
    answers: u64,
    /// Owners' asks for the agents' pictures, while they are read.
    pictures: Vec<PicturesAsk>,
    /// Owners' new agents still starting. Never kept: one unanswered when Yoke quits stays so.
    hiring: Vec<Hiring>,
    /// How long one may go unanswered (`hires::PATIENCE`).
    hire_patience: std::time::Duration,
    /// The last look for room for those that wait for it, and how long until the next.
    look: Option<hires::Look>,
    look_every: std::time::Duration,
    /// Those added on the host's Approve, for the window. Never kept.
    added: Vec<AddedHire>,
    hires_changed: bool,
    /// The host's device keys, once the app hands them over: only then does the room change its
    /// key (`key_change`).
    host_keys: Option<std::sync::Arc<HostKeys>>,
    /// Why the host can't act in this room, from its room number (chunk 1a).
    halt: Option<crate::device::numbers::Halt>,
    /// Why a key change couldn't start, the last time it was tried. Never kept.
    key_failed: Option<String>,
    /// A name the relay refused to keep for good, not asked again until the name changes. Never
    /// kept: the next launch asks once more, in case the relay has been updated.
    name_refused: Option<String>,
    /// Reads of the requests to join that failed since the last one that went through.
    join_read_failures: u32,
}

/// How long the window has to answer a guest's Send to agents before it is offered again.
const OFFER_AGAIN: std::time::Duration = std::time::Duration::from_secs(120);

/// The longest sealed body a cursor that left every canvas can have (it is about 110).
pub(crate) const LEFT_MAX: usize = 200;

/// What the host's window takes in for its canvases.
#[derive(Debug, Default, PartialEq, Serialize)]
pub struct HostTake {
    pub parts: Vec<Incoming>,
    /// Each guest's newest cursor.
    pub cursors: Vec<Seen>,
    /// Guests' Sends to agents for the window to snapshot: each once, and again if unanswered for a while.
    pub asks: Vec<CanvasAsk>,
}

/// Wakes the host's window to take canvas parts in.
pub type CanvasNotify = std::sync::Arc<dyn Fn() + Send + Sync>;

pub fn path(app_dir: &Path, project: &str) -> PathBuf {
    app_dir.join("rooms").join(format!("{project}.json"))
}

/// The members in `project`'s saved room; none when it has no room.
pub(crate) fn saved_members(app_dir: &Path, project: &str) -> io::Result<Vec<Member>> {
    #[derive(Deserialize)]
    struct Saved {
        #[serde(default)]
        members: Vec<Member>,
    }
    let saved: Option<Saved> = crate::store::read_json(&path(app_dir, project))?;
    Ok(saved.map(|s| s.members).unwrap_or_default())
}

/// The invited Owners who count now in each open room, by its file: what [`HostRoom::save`] last
/// published, and none once anything puts it in doubt. With each, its `confirmed`.
type OwnerSets = BTreeMap<PathBuf, (BTreeSet<String>, u64)>;
static OWNERS: std::sync::Mutex<OwnerSets> = std::sync::Mutex::new(BTreeMap::new());

/// How long the invited Owners count after the relay last confirmed them, this Mac asleep or
/// awake: three of the connection's pings.
const OWNERS_FOR_MS: u64 = 60_000;

fn owners<T>(f: impl FnOnce(&mut OwnerSets) -> T) -> T {
    f(&mut OWNERS.lock().unwrap_or_else(|e| e.into_inner()))
}

/// Whether `member` is let in to `project` as an Owner now, by the host or by another Owner. Only
/// the open room can say so (`HostRoom::current_owners`), never its file, which a failed save or
/// an unread member list leaves out of date.
pub fn is_admitted_owner(app_dir: &Path, project: &str, member: &str) -> bool {
    admitted_owners(app_dir, project).contains(member)
}

/// The invited people [`is_admitted_owner`] says yes to.
pub fn admitted_owners(app_dir: &Path, project: &str) -> BTreeSet<String> {
    let (ids, confirmed) =
        owners(|o| (o.get(&path(app_dir, project))).cloned()).unwrap_or_default();
    if crate::yoked::work::clock().saturating_sub(confirmed) > OWNERS_FOR_MS {
        return BTreeSet::new();
    }
    ids
}

/// Write `room` to `path` in one step: a temp file (0600), then a rename over the old one.
fn write_room(path: &Path, room: &Room) -> io::Result<()> {
    // No one counts as an Owner until `publish_owners` follows a write that worked.
    owners(|o| o.remove(path));
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::create_dir_all(path.parent().unwrap())?;
    let tmp = path.with_extension("tmp");
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&tmp)?;
    io::Write::write_all(
        &mut f,
        serde_json::to_string(room)
            .map_err(io::Error::other)?
            .as_bytes(),
    )?;
    std::fs::rename(tmp, path)
}

/// Where the host's app keeps its latest read of the relay's member list for `project`, as plain
/// JSON this Mac account (and so its agents) can read: who the relay lists (and marks as back after a removal), and
/// whom the host removed. It holds nothing the Share dialog doesn't show: no token, key, link,
/// email or photo. Kept apart from `rooms/`, which holds the room's key.
pub fn members_path(app_dir: &Path, project: &str) -> PathBuf {
    app_dir.join("room-members").join(format!("{project}.json"))
}

/// Delete `project`'s member-list read, with its room, and any half-written copy of it.
pub fn forget_members(app_dir: &Path, project: &str) {
    let file = members_path(app_dir, project);
    for path in [file.with_extension("tmp"), file] {
        match std::fs::remove_file(&path) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => {
                eprintln!("yoke: forgetting {project}'s member list: {e}");
            }
            _ => {}
        }
    }
}

/// Delete the project's saved room, and what is kept in memory of it.
pub(crate) fn remove_file(app_dir: &Path, project: &str) -> io::Result<()> {
    let path = path(app_dir, project);
    crate::front_facts::note_room(&path, None);
    std::fs::remove_file(path)
}

/// One member as the relay's member list gave them.
#[derive(Serialize)]
struct ListedMember<'a> {
    id: &'a str,
    name: &'a str,
    role: RoomRole,
    /// The relay lets them in.
    admitted: bool,
    /// The relay marks them as removed by the host and back through an invite since.
    returning: bool,
}

/// One member the host removed, as the host's app records it.
#[derive(Serialize)]
struct RemovedMember<'a> {
    id: &'a str,
    /// The relay said it recorded the removal; until then the host's app sends it again.
    relay_recorded: bool,
}

/// The file `members_path` names.
#[derive(Serialize)]
struct MembersRead<'a> {
    project: &'a str,
    room: &'a str,
    /// When the host's app read the list (ms).
    read_at: u64,
    /// The members changed while this read was on its way (a removal, an Admit, someone new), so
    /// its word that someone is back waits for the next read.
    raced_a_change: bool,
    relay: Vec<ListedMember<'a>>,
    removed: Vec<RemovedMember<'a>>,
}

impl HostRoom {
    pub fn new(app_dir: &Path, room: Room) -> io::Result<HostRoom> {
        let h = HostRoom::open(app_dir, room)?;
        h.save()?;
        Ok(h)
    }

    /// This room read again from what a Yoke that noted nothing of whether a held message's channel
    /// was private would have saved.
    #[cfg(test)]
    pub(crate) fn as_an_older_yoke_saved_it(&self, app_dir: &Path) -> HostRoom {
        let mut saved = serde_json::to_value(&self.room).unwrap();
        for h in saved["held"].as_array_mut().unwrap() {
            let h = h.as_object_mut().unwrap();
            h.remove("in_private");
            h.remove("spell");
            h.remove("private_list");
        }
        write_room(&self.path, &serde_json::from_value(saved).unwrap()).unwrap();
        let mut h = HostRoom::load(app_dir, &self.room.project)
            .unwrap()
            .unwrap();
        (h.me, h.dm_relay, h.channel_relay) = (self.me.clone(), self.dm_relay, self.channel_relay);
        h
    }

    /// As when a Yoke that kept no record of what was private had `channel` private before.
    #[cfg(test)]
    pub(crate) fn had_a_first_key(&mut self, channel: &str) {
        let k = self.room.channel_keys.entry(channel.into()).or_default();
        k.keys.push(RoomKey::random().encode());
    }

    fn open(app_dir: &Path, mut room: Room) -> io::Result<HostRoom> {
        hires::cut_off(&mut room.held);
        let key = room
            .sealing_key()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "unreadable key"))?;
        for h in &mut room.held {
            let Some(c) = &h.channel else { continue };
            // Held by a Yoke that may not have noted that its channel was private.
            h.in_private |= crate::channels::always_private(app_dir, &room.project, c, h.held_at);
            // By one that didn't keep which time that was: known while there was only one.
            if h.in_private && h.spell.is_none() {
                h.spell = only_spell(app_dir, &room.project, &room.channel_keys, c);
            }
        }
        Ok(HostRoom {
            path: path(app_dir, &room.project),
            room,
            key,
            closed: false,
            cut_off: false,
            unlisted: None,
            confirmed: crate::yoked::work::clock(),
            beads: None,
            shared: None,
            sent_tasks: None,
            sent_agents: None,
            canvas: Vec::new(),
            on_canvas: None,
            cursors: Vec::new(),
            cursor_at: std::collections::HashMap::new(),
            backlog_until: None,
            asks_sent: BTreeSet::new(),
            changes: 0,
            unchecked_leaves: Vec::new(),
            sent_before: Vec::new(),
            dropped_waiting: Vec::new(),
            offered: std::collections::HashMap::new(),
            owed: Default::default(),
            store_dir: app_dir.to_path_buf(),
            library_in: crate::library_room::Assembler::default(),
            library_unicast: false,
            registry_supported: false,
            memory_dir: |store| crate::memory_store::current(store).map(|(dir, _)| dir),
            check_ins: check_ins::CheckIns::default(),
            quiet: Vec::new(),
            library_budget: std::collections::HashMap::new(),
            channel_budget: std::collections::HashMap::new(),
            pictures: Vec::new(),
            me: None,
            dm_relay: false,
            channel_relay: false,
            requests: Vec::new(),
            answers: 0,
            hiring: Vec::new(),
            hire_patience: hires::PATIENCE,
            look: None,
            look_every: hires::LOOK_EVERY,
            added: Vec::new(),
            hires_changed: false,
            host_keys: None,
            halt: None,
            key_failed: None,
            name_refused: None,
            join_read_failures: 0,
        })
    }

    /// Starts sharing the project from this point in its thread.
    pub(crate) fn enable_project_sharing(&mut self, shown: usize) -> io::Result<()> {
        if !self.room.item_shares_only {
            return Ok(());
        }
        let previous = std::mem::replace(&mut self.room.shown, shown);
        let previous_from = self.room.shared_from.replace(shown);
        self.room.item_shares_only = false;
        if let Err(error) = self.save() {
            self.room.item_shares_only = true;
            self.room.shown = previous;
            self.room.shared_from = previous_from;
            return Err(error);
        }
        Ok(())
    }

    /// Keep what `open` told of the messages held in private: once their channels are opened, it
    /// can't be told again.
    pub(crate) fn keep_private(&self) {
        if self.room.held.iter().any(|h| h.in_private) {
            if let Err(e) = self.save() {
                eprintln!("yoke: which waiting messages are private isn't kept yet: {e}");
            }
        }
    }

    /// The saved room, read without writing anything.
    pub fn load(app_dir: &Path, project: &str) -> io::Result<Option<HostRoom>> {
        match std::fs::read_to_string(path(app_dir, project)) {
            Ok(s) => Ok(Some(HostRoom::open(
                app_dir,
                serde_json::from_str(&s).map_err(|e| {
                    crate::seal::unreadable("this project's saved sharing details", e)
                })?,
            )?)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    fn save(&self) -> io::Result<()> {
        // What the app goes by is the room as it is now, whether or not the disk takes it.
        self.note_facts();
        if self.closed {
            return Ok(());
        }
        write_room(&self.path, &self.room)?;
        self.settle();
        self.publish_owners();
        crate::project_links::admins_changed(&self.store_dir, &self.room.project, |id| {
            self.let_in(id) && self.member(id).is_some_and(|m| m.role == RoomRole::Owner)
        });
        Ok(())
    }

    /// Give back what is `owed`, now that no record holds those requests.
    fn settle(&self) {
        for spent in self.owed.take() {
            self.refund(Some(spent));
        }
    }

    /// The invited Owners whose place here is certain: let in, on the relay's member list as read
    /// on this connection, and with no leave still unchecked.
    fn current_owners(&self) -> BTreeSet<String> {
        let Some(unlisted) = &self.unlisted else {
            return BTreeSet::new();
        };
        if self.closed || self.cut_off || self.room.item_shares_only {
            return BTreeSet::new();
        }
        (self.room.members.iter())
            .filter(|m| m.role == RoomRole::Owner && self.let_in(&m.id))
            .filter(|m| !unlisted.contains(&m.id) && !self.unchecked_leaves.contains(&m.id))
            .map(|m| m.id.clone())
            .collect()
    }

    /// Only after a write that worked: what isn't saved must not count.
    fn publish_owners(&self) {
        let ids = self.current_owners();
        owners(|o| o.insert(self.path.clone(), (ids, self.confirmed)));
    }

    /// The relay has told us every change to who is in up to `at`: when a ping it answered was
    /// sent, or a connection it greeted was started. Not when the answer was read, which can be
    /// after this Mac slept.
    pub(crate) fn confirm(&mut self, at: u64) {
        self.confirmed = at;
        // A closed room's path may be another room's by now.
        if !self.closed {
            owners(|o| {
                if let Some(e) = o.get_mut(&self.path) {
                    e.1 = at;
                }
            });
        }
    }

    /// Changes to who is in may be missed from here on, so no invited Owner counts until the
    /// relay's member list is read again.
    pub(crate) fn lost_track(&mut self) {
        self.unlisted = None;
        self.check_ins.forget_people();
        // A closed room's path may be another room's by now.
        if !self.closed {
            owners(|o| o.remove(&self.path));
        }
    }

    /// Stop handling anything and saving, and keep the record: another room now writes it.
    pub(crate) fn retire(&mut self) {
        self.closed = true;
    }

    /// `retire`, giving the room that takes this one's place (`Room::moved_to`) as things are
    /// now: from an earlier copy it could offer, or give back, what was answered since.
    pub(crate) fn retire_into(
        &mut self,
        relay: &str,
        room: &str,
        org: &str,
        host: &str,
        at: u64,
    ) -> Room {
        self.retire();
        self.room.moved_to(relay, room, org, host, at)
    }

    /// Stop handling anything and forget the record (token and key).
    pub fn close(&mut self) -> io::Result<()> {
        // Closed already: the file at this path may now be a newer room's for the same project.
        if self.closed {
            return Ok(());
        }
        self.closed = true;
        // A start not yet adding its agent loses its permit with this.
        self.hiring.clear();
        crate::front_facts::note_room(&self.path, None);
        if let Some(dir) = self.rooms_parent() {
            forget_members(dir, &self.room.project);
        }
        owners(|o| o.remove(&self.path));
        match std::fs::remove_file(&self.path) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
        // Canvases still waiting for the window never go now.
        let waiting = std::mem::take(&mut self.room.asking);
        self.owe(waiting);
        self.settle();
        Ok(())
    }

    fn note_facts(&self) {
        // A closed room's path may be another room's by now.
        if !self.closed {
            crate::front_facts::note_room(&self.path, Some(self.facts()));
        }
    }

    /// Who is in the room and what it has sent them, for the front line's facts.
    pub(crate) fn facts(&self) -> RoomFacts {
        let ids = self.room.members.iter().map(|m| &m.id);
        RoomFacts {
            listed: ids.clone().cloned().collect(),
            let_in: self.all_let_in(),
            heard: self.room.heard.clone(),
            tasks: self.sent_tasks.as_ref().map(|(_, s)| s.clone()),
            agents: self.sent_agents.as_ref().map(|(_, s)| s.clone()),
        }
    }

    fn all_let_in(&self) -> BTreeSet<String> {
        let ids = self.room.members.iter().map(|m| &m.id);
        ids.filter(|id| self.let_in(id)).cloned().collect()
    }

    /// Keep what the `kind` snapshot, just sent or found unchanged, told the people it went to.
    fn note_sent(&mut self, kind: &str, hash: u64, value: &serde_json::Value) {
        fn keep<T>(
            kept: &mut Option<(u64, Sent<T>)>,
            hash: u64,
            to: BTreeSet<String>,
            read: impl FnOnce() -> Option<T>,
        ) {
            let at = crate::chat::now_ms();
            let what = match kept.take() {
                Some((was, sent)) if was == hash => Some(sent.what),
                _ => read().map(std::sync::Arc::new),
            };
            *kept = what.map(|what| (hash, Sent { to, at, what }));
        }
        let to = (self.room.snapshots_to.get(kind).cloned()).unwrap_or_default();
        match kind {
            "beads" => keep(&mut self.sent_tasks, hash, to, || {
                let beads: Vec<crate::beads::Bead> = Vec::deserialize(&value["beads"]).ok()?;
                let count = |of: &str| value[of].as_u64().unwrap_or(0);
                Some(Tasks::of(&beads).leaving_out(count("omitted"), count("omitted_open")))
            }),
            "agents" => keep(&mut self.sent_agents, hash, to, || Agents::sent(value)),
            _ => return,
        }
        self.note_facts();
    }

    fn persist(&self) {
        if let Err(e) = self.save() {
            eprintln!("yoke: saving room for {}: {e}", self.room.project);
        }
    }

    /// The first frame on a new socket: the host's Clerk access token and the last `seq` handled.
    /// `shareReplies` tells the relay this app posts replies from shared item pages, so it takes them.
    pub fn auth(&self, token: &str) -> String {
        serde_json::json!({"type": "auth", "token": token, "since": self.room.last_seq, "shareReplies": true})
            .to_string()
    }

    fn out(&self, kind: &str, id: &str, plain: &impl Serialize) -> Frame {
        self.out_with(&self.key, kind, id, plain)
    }

    /// `out`, sealed with `key` instead of the room key.
    fn out_with(&self, key: &RoomKey, kind: &str, id: &str, plain: &impl Serialize) -> Frame {
        let body = key.seal(
            Sender::Host,
            kind,
            &self.room.room,
            id,
            &serde_json::to_vec(plain).expect("serializable"),
        );
        Frame {
            v: 1,
            kind: kind.into(),
            body: Some(body),
            ..Frame::default()
        }
    }

    /// Whether `f` is a guest's word that its socket just came up (`GUEST_HERE`), sealed with
    /// the room key.
    pub fn guest_here(&self, f: &Frame) -> bool {
        f.kind == "presence"
            && f.from.as_deref().is_some_and(|m| m != HOST && m != RELAY)
            && f.body.as_deref().is_some_and(|b| {
                self.key
                    .open(Sender::Guest, "presence", &self.room.room, b)
                    .is_ok_and(|(id, _)| id == GUEST_HERE)
            })
    }

    /// A sealed heartbeat that tells guests which Library replies the host supports.
    pub fn presence(&self) -> Frame {
        self.out(
            "presence",
            "host",
            &serde_json::json!({
                "host": "online",
                "libraryRecipient": self.library_unicast,
                "libraryUnicast": self.library_unicast,
            }),
        )
    }

    /// The room key wrapped to `member`'s pinned one-time key: unsealed, since they can't open
    /// a sealed frame yet.
    fn key_for(&self, member: &str) -> Option<Frame> {
        let ask = self.room.key_asks.get(member)?;
        let pk: [u8; 32] =
            base64::Engine::decode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, &ask.pk)
                .ok()?
                .try_into()
                .ok()?;
        match crate::keywrap::wrap(&self.key, &pk, &ask.token, &self.room.room, member) {
            Ok(body) => Some(Frame {
                v: 1,
                kind: "ack".into(),
                body: Some(body),
                ..Frame::default()
            }),
            Err(e) => {
                eprintln!("yoke: couldn't hand room member {member:?} the key: {e}");
                None
            }
        }
    }

    /// A guest's ask for the room key. It counts only with a MAC under the token of one of this
    /// room's outstanding invites; it pins that key, in place of one before (they were invited
    /// again after leaving, or for a second Mac), and uses up the token. The room key goes to it
    /// only when the host presses Admit after that, so someone already let in waits for Admit
    /// again: a relay that has seen an invite's link (as one it emails) could ask in their name.
    /// `admit_requester` and `admit_addressee` press it for the host, for the one person an invite
    /// was made for, on the relay's word for who they are.
    /// The same ask later, from a guest who missed the answer, is answered again. Also the invite
    /// whose token this ask used up, if it used one.
    fn on_key_ask(
        &mut self,
        member: &str,
        ask: ([u8; 32], [u8; 32]),
    ) -> (Vec<Frame>, Option<String>) {
        let room = self.room.room.clone();
        let pk = base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, ask.0);
        let proves = |token: &str| crate::keywrap::ask_from(token, &ask, &room, member);
        let pinned = self.room.key_asks.get(member);
        if pinned.is_some_and(|k| k.pk == pk && proves(&k.token)) {
            let admitted = self.member(member).is_some_and(|m| m.admitted);
            let key = if admitted { self.key_for(member) } else { None };
            return (key.into_iter().collect(), None);
        }
        let proved = self.room.key_tokens.iter().find_map(|(id, token)| {
            (self.room.invites.contains(id) && proves(token)).then(|| id.clone())
        });
        let Some(id) = proved else {
            eprintln!("yoke: refused a key ask from room member {member:?} that no invite made");
            return (Vec::new(), None);
        };
        let token = self.room.key_tokens.remove(&id).expect("just found");
        self.room
            .key_asks
            .insert(member.to_string(), KeyAsk { pk, token });
        if let Some(m) = self.room.members.iter_mut().find(|m| m.id == member) {
            m.asked_again |= m.admitted;
            m.admitted = false;
        }
        (Vec::new(), Some(id))
    }

    /// A single-use invite's link, after the relay made the invite `id` with `secret`: the room
    /// keeps the invite, and the token in its link that the guest's ask for the key must prove.
    pub fn keyless_invite(&mut self, id: &str, secret: &str) -> String {
        self.keyless_invite_by(id, secret, Maker::Host)
    }

    /// `keyless_invite`, made by `by`.
    fn keyless_invite_by(&mut self, id: &str, secret: &str, by: Maker) -> String {
        let token = crate::keywrap::new_token();
        self.room.invites.push(id.into());
        self.room.invited_by.insert(id.into(), by);
        self.room.key_tokens.insert(id.into(), token.clone());
        // One save: the invite, its maker and its token are on disk together or not at all.
        self.persist();
        invite_link(&self.room, secret, &token)
    }

    pub(crate) fn ack(&self, id: &str, ack: &Ack) -> Frame {
        self.out("ack", id, &serde_json::json!({"id": id, "ack": ack}))
    }

    /// Handle one frame from the relay; returns the frames to send back.
    pub fn on_frame(&mut self, f: Frame, sous: &dyn Sous, members: &dyn Members) -> Vec<Frame> {
        if self.closed {
            return Vec::new();
        }
        // The relay's own frames: `hello`'s seq is the room's newest, not this frame's.
        match f.kind.as_str() {
            "hello" => {
                self.lost_track();
                self.backlog_until = f.seq;
                self.asks_sent.clear();
                self.library_unicast = f.library_unicast == Some(true);
                self.registry_supported = f.registry == Some(true);
                self.dm_relay = f.dm == Some(true);
                self.channel_relay = f.channels == Some(true);
                self.me = f.member.clone().filter(|m| !m.is_empty());
                self.wait_again_for_the_missing(crate::chat::now_ms() / 1000);
                let change = self.room.key_change.as_ref();
                let sent = change.map(|c| c.sent.clone()).unwrap_or_default();
                // Each connect tries the room's key change again, from where it stopped.
                if let Err(e) = self.drive_key_change(members, crate::chat::now_ms() / 1000) {
                    eprintln!("yoke: changing the room's key: {e}");
                }
                self.sent_before = sent;
                return Vec::new();
            }
            // At migration epoch 0 proves nothing (§8), and see `frozen` for the rest. The seq
            // doesn't move: the relay sends these again after.
            _ if self.frozen() => {
                if f.kind == "member" {
                    self.lost_track();
                    // How someone left is the relay's word at any epoch, and a key change under
                    // way must know it.
                    if f.from.as_deref() == Some(RELAY) && f.left == Some(true) {
                        self.how_they_left(&f);
                        self.persist();
                    }
                }
                return Vec::new();
            }
            // Never stored, so nothing to persist; only a guest's is ours to read.
            "presence" => {
                let from = f.from.as_deref().unwrap_or_default();
                if from == HOST || from.is_empty() {
                    return Vec::new();
                }
                let body = f.body.as_deref().unwrap_or("");
                if let Some(answer) = self.old_epoch(from, body) {
                    return answer;
                }
                if crate::library_room::is_library(body) {
                    return self.on_library(from, body, sous, members);
                }
                return self.on_cursor(from, body);
            }
            // An error doesn't say which frame it refers to, so nothing waits on one.
            "error" => {
                eprintln!(
                    "yoke: the relay refused a frame: {}",
                    f.error.as_deref().unwrap_or("?")
                );
                return Vec::new();
            }
            _ => {}
        }
        if let Some(seq) = f.seq {
            // A backlog replay of something already handled.
            if seq <= self.room.last_seq {
                return Vec::new();
            }
        }
        let from = f.from.clone().unwrap_or_default();
        let old = match (from.as_str(), f.body.as_deref()) {
            (HOST | RELAY | "", _) | (_, None) => None,
            (member, Some(body)) => self.old_epoch(member, body),
        };
        let out = if let Some(answer) = old {
            answer
        } else {
            self.dispatch(&f, &from, sous, members)
        };
        if let Some(seq) = f.seq {
            self.room.last_seq = seq;
        }
        self.persist();
        out
    }

    /// A stored frame from the relay or a member, after the epoch check.
    fn dispatch(
        &mut self,
        f: &Frame,
        from: &str,
        sous: &dyn Sous,
        members: &dyn Members,
    ) -> Vec<Frame> {
        match f.kind.as_str() {
            "send" if from != HOST && !from.is_empty() => {
                // An ask with no place in the room's order counts as late: refused, not done.
                let backlog = match (f.seq, self.backlog_until) {
                    (Some(s), Some(until)) => s <= until,
                    _ => true,
                };
                self.on_send(
                    from,
                    f.body.as_deref().unwrap_or(""),
                    backlog,
                    sous,
                    members,
                )
            }
            SHARE_REPLY if from != HOST && from != RELAY && !from.is_empty() => {
                self.on_share_reply(from, f.body.as_deref().unwrap_or(""), sous, members)
            }
            "member" if from == RELAY => match (&f.member, &f.name) {
                (Some(id), _) if f.left == Some(true) => {
                    let dropped = self.dropped_waiting.iter().position(|m| m.id == *id);
                    let dropped = dropped.map(|i| self.dropped_waiting.remove(i));
                    let was = self.member(id).cloned().or(dropped);
                    self.how_they_left(f);
                    self.left(id, members);
                    if let (Some(domain), Some(m)) = (&f.left_domain, was) {
                        if self.member(id).is_none() {
                            self.left_domain(m, domain);
                        }
                    }
                    Vec::new()
                }
                // About someone the host removed: the frame may have been on its way since before a
                // removal the host just made, and an older one may name an older role. The relay's
                // member list, read now, decides (see `merge`).
                (Some(id), Some(_))
                    if f.returning == Some(true) || self.room.returned.iter().any(|r| r == id) =>
                {
                    let list = match members.list() {
                        Ok(list) => list,
                        Err(e) => {
                            eprintln!("yoke: checking whether a removed member is back: {e}");
                            return Vec::new();
                        }
                    };
                    // Back through a reusable link the host still holds for their role: let in, as
                    // anyone who opens it is. The frame names that link and says the relay let them
                    // in, and the list read now confirms they're back and in. A single-use invite
                    // names no link of the host's, so it always waits for the host's Admit.
                    let by_link = f.returning == Some(true)
                        && f.admitted == Some(true)
                        && list.iter().any(|m| {
                            m.id == *id
                                && m.returning
                                && m.admitted
                                && f.invite.as_deref().is_some_and(|i| {
                                    self.room
                                        .links
                                        .iter()
                                        .any(|l| l.id == i && l.role == m.role)
                                })
                        });
                    self.merge(list);
                    if !by_link || !self.room.returned.iter().any(|r| r == id) {
                        return Vec::new();
                    }
                    let (frames, done) = self.admit(id, sous, members);
                    if let Err(e) = done {
                        eprintln!("yoke: letting in a removed member back through a link: {e}");
                    }
                    frames
                }
                (Some(id), Some(name)) => {
                    let role = f.role.unwrap_or_default();
                    self.room.left_domain.retain(|l| l.id != *id);
                    self.came_in(id, f.joined.clone());
                    self.joined(id, name, f.photo.clone(), role);
                    // An email invite or a sharing domain is made only by the project's creator,
                    // on the project server, which lets its address's owner, or someone with a
                    // verified mailbox at the domain, in with no Admit. Neither carries a room key.
                    let by_server = matches!(f.by.as_deref(), Some("address" | "domain"));
                    if f.admitted == Some(true)
                        && (self.link_admits(role, f.invite.as_deref()) || by_server)
                    {
                        // That link holds the room key. On the relay's word alone it never goes out.
                        self.room.key_asks.remove(id);
                        self.admitted_now(id, sous).0
                    } else {
                        Vec::new()
                    }
                }
                _ => Vec::new(),
            },
            "yjs" if from != HOST && !from.is_empty() => {
                self.on_canvas(from, f.body.as_deref().unwrap_or(""));
                Vec::new()
            }
            "yjs" => Vec::new(),
            crate::dm::KIND if from != HOST && !from.is_empty() => {
                self.on_dm(from, f.body.as_deref().unwrap_or(""), sous)
            }
            other => {
                eprintln!("yoke: refused a {other:?} frame from room member {from:?}");
                Vec::new()
            }
        }
    }

    /// A member's frame under an epoch older than the room's current one, live or replayed, is
    /// dropped: the old key may be held by someone removed. The member hears of the current
    /// epoch once, so a device that was only behind fetches its row and sends again (K6a).
    fn old_epoch(&mut self, member: &str, body: &str) -> Option<Vec<Frame>> {
        use crate::device::epochs::{from_member, FromMember};
        let current = self.key.epoch();
        let announced = self
            .room
            .announcement
            .clone()
            .filter(|a| a.body.epoch == current);
        let can_answer = announced.is_some();
        match from_member(current, &mut self.room.epoch_told, member, body, can_answer) {
            FromMember::Take => None,
            FromMember::Drop { answer } => {
                eprintln!("yoke: dropped a frame from {member} under an older room key");
                let told = announced.as_ref().filter(|_| answer).map(|a| Frame {
                    v: 1,
                    kind: EPOCH.into(),
                    to: Some(member.into()),
                    body: Some(serde_json::to_string(a).expect("an announcement serializes")),
                    ..Frame::default()
                });
                Some(told.into_iter().collect())
            }
        }
    }

    /// A reply posted on the page of one of this Mac's shared items. It is sealed with that link's
    /// key, not the room's, so it goes into the chat only once it opens with the key of a live link
    /// in this room, from the person the relay signed in: the host as the host, a member as their
    /// own Send would, Hold and Admit included. The page has no socket to read an answer on, so none
    /// is sent; a repeat of one already taken is dropped.
    fn on_share_reply(
        &mut self,
        from: &str,
        body: &str,
        sous: &dyn Sous,
        members: &dyn Members,
    ) -> Vec<Frame> {
        #[derive(Deserialize)]
        struct Posted {
            share: String,
            id: String,
            sealed: String,
        }
        let valid = |id: &str| {
            (16..=32).contains(&id.len())
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        };
        let Some(posted) = serde_json::from_str::<Posted>(body)
            .ok()
            .filter(|p| valid(&p.id))
        else {
            eprintln!("yoke: a reply from a shared item page wasn't one");
            return Vec::new();
        };
        let Some((target, text)) = crate::item_shares::open_reply(
            &self.store_dir,
            &self.room.room,
            &posted.share,
            &posted.sealed,
        ) else {
            eprintln!("yoke: a reply from a shared item page didn't open with a live link's key");
            return Vec::new();
        };
        let id = format!("{PAGE_REPLY_ID}{}", posted.id);
        let taken = |h: &Self| {
            h.room.done.iter().any(|d| d.member == from && d.id == id)
                || h.room.held.iter().any(|h| h.member == from && h.id == id)
                || h.room
                    .host_replies
                    .iter()
                    .any(|h| h.member == from && h.id == id)
        };
        if taken(self) {
            return Vec::new();
        }
        let context = target.reply_context();
        if self.me.as_deref() == Some(from) {
            let reply = Held {
                member: from.into(),
                id,
                text,
                context: Some(context),
                canvas: None,
                drew: None,
                cook: None,
                channel: None,
                in_private: false,
                spell: None,
                private_list: None,
                logged: false,
                hire: None,
                offer: None,
                held_at: None,
                capped: None,
                approved: None,
                spent: None,
            };
            if !self.post_host_reply(&reply, sous, true) {
                self.room.host_replies.push(reply);
                if self.room.host_replies.len() > HOST_REPLIES_KEPT {
                    let over = self.room.host_replies.len() - HOST_REPLIES_KEPT;
                    self.room.host_replies.drain(..over);
                    eprintln!("yoke: dropped the oldest of the host's replies waiting to post");
                }
                self.persist();
            }
            return Vec::new();
        }
        let msg = GuestSend {
            text,
            context: Some(context),
            canvas: None,
            cook: None,
            channel: None,
            agent: None,
            id: None,
            to: None,
            _role: None,
            _author: None,
        };
        // Only what was kept matters: an answer's frame would reach nobody waiting for it.
        self.take_send(from, &id, msg, sous, members);
        Vec::new()
    }

    /// Post the host's own reply from a shared item page in the chat as theirs; false when the
    /// chat couldn't take it, so it is tried again. A refusal is logged only on the `first` try,
    /// not on each tick after.
    fn post_host_reply(&mut self, reply: &Held, sous: &dyn Sous, first: bool) -> bool {
        let author = Author {
            name: sous.host_name(),
            ..Author::default()
        };
        if let Some(ack) = self.went_as(reply, sous) {
            self.finish(&reply.member, &reply.id, ack);
            return true;
        }
        let message = crate::store::new_id();
        self.note_going(reply, &message, None);
        let sent = sous.send(
            &reply.text,
            reply.context.as_deref(),
            &author,
            Some(message),
        );
        self.forget_going(&reply.member, &reply.id);
        match sent {
            Ok(Event::Sent { id: message, .. }) => {
                self.finish(&reply.member, &reply.id, Ack::Sent { message });
                true
            }
            Ok(_) => {
                eprintln!("yoke: posting the host's reply from a shared item page: unexpected thread event");
                true
            }
            Err(e) => {
                if first {
                    eprintln!(
                        "yoke: posting the host's reply from a shared item page: {}; trying again",
                        e.why()
                    );
                }
                false
            }
        }
    }

    /// Try again to post the host's replies from shared item pages that couldn't go before,
    /// oldest first, stopping at the first that still can't. True when one went.
    pub fn retry_host_replies(&mut self, sous: &dyn Sous) -> bool {
        // The room this project moved to holds them now.
        if self.closed {
            return false;
        }
        let mut posted = false;
        while let Some(reply) = self.room.host_replies.first().cloned() {
            if !self.post_host_reply(&reply, sous, false) {
                break;
            }
            self.room.host_replies.remove(0);
            posted = true;
        }
        if posted {
            self.persist();
        }
        posted
    }

    fn on_send(
        &mut self,
        member: &str,
        body: &str,
        backlog: bool,
        sous: &dyn Sous,
        members: &dyn Members,
    ) -> Vec<Frame> {
        // Removed by the host: the relay's backlog may still replay what they sent. Someone back
        // through an invite asks for the room key first; if their return wasn't confirmed yet (the
        // relay couldn't be asked), that ask is the cue to ask again.
        let ask = crate::keywrap::parse_ask(body);
        if self.room.revoked.iter().any(|r| r == member) {
            let Some(ask) = ask else {
                return Vec::new();
            };
            if let Err(e) = self.refresh(members) {
                eprintln!("yoke: checking whether a removed member is back: {e}");
            }
            if self.room.revoked.iter().any(|r| r == member) {
                // Not confirmed yet. The ask is still kept if a live invite's token proves it, so
                // the host's Admit can hand them the key once a later read confirms the return.
                // It sends nothing and lets no one in; an ask from before the removal proves no
                // token, since each is spent on its first ask.
                let (_, spent) = self.on_key_ask(member, ask);
                // A removed person's return waits for the host's own Admit, request or not.
                if let Some(id) = spent {
                    self.room.join_invites.remove(&id);
                    self.room.emailed_invites.remove(&id);
                    self.persist();
                }
                return Vec::new();
            }
        }
        if let Some(ask) = ask {
            let (frames, spent) = self.on_key_ask(member, ask);
            return match spent {
                Some(id) => match self.room.emailed_invites.remove(&id) {
                    Some(role) => self.admit_addressee(member, &id, role, frames, sous, members),
                    None => self.admit_requester(member, &id, frames, sous, members),
                },
                None => frames,
            };
        }
        let (id, plain) = match self.key.open(Sender::Guest, "send", &self.room.room, body) {
            Ok(x) => x,
            Err(e) => {
                eprintln!("yoke: a message from room member {member:?} couldn't be opened: {e}");
                return Vec::new();
            }
        };
        if let Some(d) = self
            .room
            .done
            .iter()
            .find(|d| d.member == member && d.id == id)
        {
            return vec![self.ack(&id, &d.ack)];
        }
        if let Some(h) = self
            .room
            .held
            .iter()
            .find(|h| h.member == member && h.id == id)
        {
            let waiting = !self.member(&h.member).is_some_and(|m| m.admitted);
            return vec![self.ack(
                &id,
                &if waiting {
                    Ack::Waiting
                } else {
                    let room = h.waits_for_room().then(|| hires::WAITS_FOR_ROOM.into());
                    let starts = h.starts_itself().then(|| hires::STARTS_ITSELF.into());
                    let error = h.capped.clone().or(room).or(starts);
                    Ack::Held { error }
                },
            )];
        }
        // A Send to agents the window is still snapshotting: its ack comes when it answers, or now
        // if Yoke quit while sending it. The window may not know of it since then.
        if self
            .room
            .asking
            .iter()
            .any(|h| h.member == member && h.id == id)
        {
            let settled = self.settle_canvases(sous);
            let mut waiting = self.room.asking.iter();
            if waiting.any(|h| h.member == member && h.id == id) {
                if let Some(n) = &self.on_canvas {
                    n();
                }
            }
            return settled;
        }
        // An Owner's new agent still starting: its ack comes once it has.
        if self.hiring.iter().any(|h| h.member == member && h.id == id) {
            return Vec::new();
        }
        if let Ok(a) = serde_json::from_slice::<GuestAsk>(&plain) {
            return self.on_ask(member, &id, a, backlog, sous, members);
        }
        let msg = match serde_json::from_slice::<GuestSend>(&plain) {
            Ok(m) if !m.text.trim().is_empty() => m,
            Ok(_) => {
                return vec![self.finish(
                    member,
                    &id,
                    Ack::Refused {
                        error: "empty message".into(),
                    },
                )]
            }
            Err(e) => {
                return vec![self.finish(
                    member,
                    &id,
                    Ack::Refused {
                        error: format!("{NOT_A_MESSAGE}: {e}"),
                    },
                )]
            }
        };
        self.take_send(member, &id, msg, sous, members)
    }

    /// A member's message, opened: to the agents now, or held for Admit or the host's Hold.
    fn take_send(
        &mut self,
        member: &str,
        id: &str,
        msg: GuestSend,
        sous: &dyn Sous,
        members: &dyn Members,
    ) -> Vec<Frame> {
        let id = id.to_string();
        if let Some(to) = &msg.agent {
            return self.take_owner_ask(member, &id, to, &msg, sous);
        }
        if msg.canvas.is_some() && sous.without_agents() {
            let error = NO_AGENTS_HERE.into();
            return vec![self.finish(member, &id, Ack::Refused { error })];
        }
        if let Some(c) = &msg.canvas {
            let known = crate::canvas::canvas_path(&c.bead, &c.canvas).is_ok()
                && self.beads.as_ref().is_some_and(|b| b.contains(&c.bead));
            if !known {
                return vec![self.finish(
                    member,
                    &id,
                    Ack::Refused {
                        error: "that canvas isn't on this project's board".into(),
                    },
                )];
            }
        }
        let mut held = Held {
            member: member.into(),
            id: id.clone(),
            text: msg.text,
            context: msg.context,
            drew: (msg.canvas.as_ref().and(msg.id.as_ref()))
                .and_then(|v| v.as_str())
                .filter(|d| d.len() <= DREW_MAX)
                .map(str::to_string),
            canvas: msg.canvas,
            cook: msg.cook,
            channel: msg.channel,
            in_private: false,
            spell: None,
            private_list: None,
            logged: false,
            hire: None,
            offer: None,
            held_at: Some(crate::chat::now_ms()),
            capped: None,
            approved: None,
            spent: None,
        };
        match self.written_in(msg.to.as_ref(), held.channel.as_deref()) {
            Some(nth) => {
                held.in_private = true;
                held.spell = Some(nth);
            }
            None => {
                held.in_private = self.in_private(&held);
                held.spell = self.spell(&held);
            }
        }
        let (dir, project) = (&self.store_dir, &self.room.project);
        held.private_list = (held.channel.as_deref().zip(held.spell))
            .and_then(|(c, nth)| crate::channels::list_now(dir, project, c, nth));
        let m = match self.gate(&held, sous, members) {
            Ok(m) => m,
            Err(Shut::Unchecked) => {
                self.room.held.push(held);
                return vec![self.ack(&id, &Ack::Held { error: None })];
            }
            Err(Shut::Waiting) => {
                self.room.held.push(held);
                return vec![self.ack(&id, &Ack::Waiting)];
            }
            Err(no) => {
                let error = no.words().into();
                return vec![self.finish(member, &id, Ack::Refused { error })];
            }
        };
        // Yoke quit while sending it: settled before the day is counted, so it counts once.
        if let Some(ack) = self.went_as(&held, sous) {
            return vec![self.finish(&m.id, &id, ack)];
        }
        let passes = self.passes_held(&held, sous);
        let (spent, capped) = match passes.as_ref().map(|_| self.cap(&held, sous, None)) {
            Some(Err(why)) => (None, Some(why)),
            Some(Ok(spent)) => (spent, None),
            None => (None, None),
        };
        let waits = passes.is_none() || capped.is_some();
        // No agent is given it, so there is nothing to approve and no day to count it in.
        let people = waits && self.only_for_people(&held, sous);
        let entry = match &passes {
            _ if people => &Approval::NotRequired,
            Some(approval) if !waits => approval,
            _ => &Approval::Pending,
        };
        if self.enter(&held, entry).is_err() {
            self.refund(spent);
            let error = NOT_LOGGED.into();
            return vec![self.finish(&m.id, &id, Ack::Refused { error })];
        }
        if waits && !people {
            held.logged = true;
            held.capped = capped.clone();
            self.room.held.push(held);
            return vec![self.ack(&id, &Ack::Held { error: capped })];
        }
        let gone = match people {
            true => self.deliver_to_people(&m, &held, sous),
            false => self.deliver(&m, &held, sous, false, spent.as_ref(), passes.as_ref()),
        };
        match gone {
            Ok(f) => f.into_iter().collect(),
            Err(e) => {
                // Nothing went, so the day keeps its place.
                if matches!(e, Undelivered::NotSent(_)) {
                    self.owed.borrow_mut().extend(spent);
                }
                let told = self.finish(&m.id, &id, e.ack());
                self.persist();
                vec![told]
            }
        }
    }

    /// Whether `h`'s author may ask its agent at all, as access is now, before approval and the
    /// cap: the member, or what stops them. The relay's list is read first when the host's own
    /// doesn't settle who they are.
    fn gate(&mut self, h: &Held, sous: &dyn Sous, members: &dyn Members) -> Result<Member, Shut> {
        let member = h.member.as_str();
        let unchecked = self.unchecked_leaves.iter().any(|u| u == member);
        if self.member(member).is_none() || unchecked {
            if let Err(e) = self.refresh(members) {
                eprintln!("yoke: listing room members: {e}");
            }
        }
        // A leave that still can't be checked: they may be back waiting on the relay, so the
        // host approves this one.
        if self.unchecked_leaves.iter().any(|u| u == member) {
            return Err(Shut::Unchecked);
        }
        // Someone who joined after the last member list, or one that couldn't be
        // read: the relay vouches for `from`, so hold it for Admit.
        let Some(m) = self.member(member).cloned() else {
            return Err(Shut::Waiting);
        };
        if m.role == RoomRole::Viewer {
            return Err(Shut::Viewer);
        }
        // Nothing an invited person sends starts the host's agents until the host approves it,
        // unless the agent asked lets it through. Nor are they told that its channel is gone or closed
        // to them: that is for those let in, and is checked once they are.
        if !m.admitted {
            return Err(Shut::Waiting);
        }
        if moved(&h.id, sous) {
            return Err(Shut::Moved);
        }
        match self.channel_refusal(&m.id, h) {
            Some(no) => Err(no),
            None => Ok(m),
        }
    }

    pub(crate) fn project(&self) -> &str {
        &self.room.project
    }

    /// A front-line message as the checks here take one.
    fn asked_of(member: &str, id: &str, channel: &str, target: &str) -> Held {
        Held {
            member: member.into(),
            id: id.into(),
            text: String::new(),
            context: None,
            canvas: None,
            drew: None,
            cook: Some(target.into()),
            channel: Some(channel.into()),
            in_private: false,
            spell: None,
            private_list: None,
            logged: false,
            hire: None,
            offer: None,
            held_at: None,
            capped: None,
            approved: None,
            spent: None,
        }
    }

    /// `instant::scope::standing` for the invited person `member`: `gate`, as `take_send` runs it.
    pub(crate) fn standing(
        &mut self,
        member: &str,
        id: &str,
        channel: &str,
        target: &str,
        sous: &dyn Sous,
        members: &dyn Members,
    ) -> Result<(), Verdict> {
        // Removed by the host, even while the relay hasn't taken them off its list yet.
        if self.closed || self.room.revoked.iter().any(|r| r == member) {
            return Err(Verdict::Refused {
                of: Refusal::Author,
                words: NOT_IN_PROJECT.into(),
            });
        }
        let h = Self::asked_of(member, id, channel, target);
        let Err(no) = self.gate(&h, sous, members) else {
            return Ok(());
        };
        let held = |why| Verdict::Held { why, words: None };
        Err(match no {
            Shut::Unchecked => held(Hold::Unchecked),
            Shut::Waiting => held(Hold::Admit),
            // Nobody knows who may read it, so nothing goes and nothing is ended.
            Shut::ChannelsUnread => held(Hold::Unchecked),
            no => Verdict::Refused {
                of: match no {
                    Shut::Viewer | Shut::ChannelGone => Refusal::Author,
                    Shut::ChannelAgents => Refusal::Target,
                    _ => Refusal::Message,
                },
                words: no.words().into(),
            },
        })
    }

    /// The rest of `instant::scope::authorize` for an invited person in good `standing`: approval
    /// and autonomy, then the day's limit, as `take_send` checks them. The host's Approve counts
    /// for its own target only, and one already counted for this target isn't counted again. While
    /// `paused`, one that is approved waits for Resume, uncounted.
    pub(crate) fn pass(&self, member: &str, ask: &Ask, paused: bool, sous: &dyn Sous) -> Verdict {
        let target = ask.target;
        let approved = ask.approval.filter(|a| a.target == target);
        let approval = match approved {
            Some(a) => Approval::ApprovedBy { name: a.by.clone() },
            None => match self.passes(member, Some(target), sous) {
                Some(p) => p,
                None => {
                    return Verdict::Held {
                        why: Hold::Approve,
                        words: None,
                    }
                }
            },
        };
        if paused {
            return Verdict::Paused;
        }
        if ask.act == Act::Answer || ask.counted.is_some_and(|c| c.agent == target) {
            return Verdict::Go {
                counted: None,
                approval,
            };
        }
        let h = Self::asked_of(member, ask.id, &ask.scope.channel, target);
        match self.cap(&h, sous, Some(ask.id)) {
            Ok(spent) => Verdict::Go {
                counted: spent.map(|s| Counted {
                    agent: s.cook,
                    day: s.day,
                }),
                approval,
            },
            Err(words) => Verdict::Held {
                why: Hold::Cap,
                words: Some(words),
            },
        }
    }

    /// Why `member`'s message `h` can't go in the channel it names, if it can't: they can't read
    /// that channel, it doesn't hold the agent asked, or it was private when they wrote `h`,
    /// and who for isn't known or they weren't one of them. An ack reaches everyone let in, so this never
    /// names the channel or its agents.
    fn channel_refusal(&self, member: &str, h: &Held) -> Option<Shut> {
        let id = h.channel.as_deref()?;
        if id == crate::channels::GENERAL {
            return None;
        }
        let view = match crate::channels::view(&self.store_dir, &self.room.project) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("yoke: a room message waits on the project's channels: {e}");
                return Some(Shut::ChannelsUnread);
            }
        };
        let open = (view.channels.iter()).find(|c| c.id == id && c.open_to(member));
        let Some(channel) = open else {
            return Some(Shut::ChannelGone);
        };
        if channel.refusal(h.cook.as_deref()).is_some() {
            return Some(Shut::ChannelAgents);
        }
        if !h.in_private {
            return None;
        }
        if h.spell == Some(crate::channels::UNKNOWN) {
            return Some(Shut::WrittenPrivate);
        }
        let written = match crate::channels::written(&self.store_dir, &self.room.project) {
            Ok(w) => w,
            Err(e) => {
                eprintln!("yoke: a room message waits on what was private in its channel: {e}");
                return Some(Shut::ChannelsUnread);
            }
        };
        let theirs = match written.held(channel, h.spell) {
            // Nobody's when which time isn't known, and there was more than one.
            Some(s) => s.people.iter().any(|p| p == member),
            // Never private: taken in while the channels couldn't be read.
            None => h.spell.is_none(),
        };
        (!theirs).then_some(Shut::WrittenPrivate)
    }

    /// Whether a message sent in `channel` waits here for the host's Admit or Approve.
    pub fn waits_in(&self, channel: &str) -> bool {
        (self.room.held.iter()).any(|h| h.channel.as_deref() == Some(channel))
    }

    /// Record that a member's message `h` is sent in the channel it names, before it is: the id
    /// to send it under. None in General.
    fn place(&self, h: &Held) -> Result<Option<String>, String> {
        let (dir, project) = (&self.store_dir, &self.room.project);
        let channel = h.channel.as_deref();
        let (nth, list) = (h.spell, h.private_list);
        crate::channels::place_held_under(dir, project, channel, h.in_private, nth, list).map_err(
            |e| {
                eprintln!("yoke: a room message couldn't be recorded in its channel: {e}");
                CHANNELS_UNREAD.into()
            },
        )
    }

    /// Whether the channel `h` names is private now; so when the channels can't be read.
    fn in_private(&self, h: &Held) -> bool {
        let Some(id) = h.channel.as_deref() else {
            return false;
        };
        crate::channels::view(&self.store_dir, &self.room.project).map_or(true, |v| {
            v.channels.iter().any(|c| c.id == id && c.people.is_some())
        })
    }

    /// Which time `channel` was private when a message in it was written, whose `to` says it was
    /// (`to_people`): the one with the key there, or with none there the only one. `UNKNOWN` when
    /// that can't be told; None when `to` doesn't say it.
    fn written_in(&self, to: Option<&serde_json::Value>, channel: Option<&str>) -> Option<usize> {
        let key = to?.as_str()?.strip_prefix(TO_CHANNEL_PEOPLE)?;
        let channel = channel.filter(|c| *c != crate::channels::GENERAL)?;
        let nth = if key.is_empty() {
            let (dir, room) = (&self.store_dir, &self.room);
            only_spell(dir, &room.project, &room.channel_keys, channel)
        } else {
            let to = format!("{TO_CHANNEL_PEOPLE}{key}");
            let has = |k: &ChannelKeys| k.keys.iter().any(|k| to_people(Some(k)) == to);
            let mut keys = self.room.channel_keys.iter();
            keys.find_map(|(id, k)| {
                let nth = nth_of(id, channel)?;
                has(k).then_some(nth)
            })
        };
        Some(nth.unwrap_or(crate::channels::UNKNOWN))
    }

    /// Which time the channel `h` names is private now, if it is and that can be read.
    fn spell(&self, h: &Held) -> Option<usize> {
        self.private_now(h.channel.as_deref()).ok().flatten()
    }

    /// Which time `channel` is private now, if it is. General never is.
    fn private_now(&self, channel: Option<&str>) -> crate::bridge::Result<Option<usize>> {
        let Some(id) = channel.filter(|c| *c != crate::channels::GENERAL) else {
            return Ok(None);
        };
        let (dir, project) = (&self.store_dir, &self.room.project);
        let view = crate::channels::view(dir, project)?;
        let written = crate::channels::written(dir, project)?;
        let c = (view.channels.iter()).find(|c| c.id == id);
        Ok(c.and_then(|c| written.now(c)).map(|s| s.nth))
    }

    /// An Owner's ask: done here with the host's own sign-in, for an admitted Owner only, and
    /// answered sealed with the ask's reply key. Approval doesn't apply: it holds messages to the
    /// agents, and this is none. One from the `backlog` was sent while this app wasn't reading,
    /// so its guest has stopped waiting: it is refused, never done late.
    fn on_ask(
        &mut self,
        member: &str,
        id: &str,
        a: GuestAsk,
        backlog: bool,
        sous: &dyn Sous,
        members: &dyn Members,
    ) -> Vec<Frame> {
        let Some(reply) = RoomKey::decode(&a.reply) else {
            let error = "the ask's reply key isn't one".to_string();
            return vec![self.finish(member, id, Ack::Refused { error })];
        };
        if backlog {
            let error = ASK_MISSED.to_string();
            return vec![self.finish(member, id, Ack::Refused { error })];
        }
        let accountable = matches!(a.ask, OwnerAsk::Accountable { .. });
        let cancel = matches!(a.ask, OwnerAsk::Cancel { .. });
        let people = matches!(
            a.ask,
            OwnerAsk::Invite { .. }
                | OwnerAsk::Admit { .. }
                | OwnerAsk::Remove { .. }
                | OwnerAsk::Members
                | OwnerAsk::Link { .. }
                | OwnerAsk::Links
                | OwnerAsk::RevokeLink { .. }
        );
        // Who is Accountable is a Collaborator's (or Team lead's) to change too, and so is
        // cancelling their own message; inviting, admitting and removing people is a Team
        // lead's too, within the checks below; joining or leaving a channel is anyone's who is
        // let in; every other ask is an Owner's.
        let seat = matches!(
            a.ask,
            OwnerAsk::JoinChannel { .. } | OwnerAsk::LeaveChannel { .. }
        );
        let allowed = |h: &HostRoom| {
            if seat {
                return h.let_in(member);
            }
            h.member(member).is_some_and(|m| {
                m.admitted
                    && (m.role == RoomRole::Owner
                        || ((accountable || cancel)
                            && matches!(m.role, RoomRole::Lead | RoomRole::Collaborator))
                        || (people && m.role == RoomRole::Lead))
            })
        };
        // Someone allowed as far as the host knows is checked with the relay's word as of now,
        // in case they were made less since; anyone else is refused without asking it.
        let checked = if allowed(self) || self.member(member).is_none() {
            self.refresh(members).inspect_err(|e| {
                eprintln!("yoke: checking an Owner's role with the relay: {e}");
            })
        } else {
            Ok(())
        };
        let steer = matches!(a.ask, OwnerAsk::Steer { .. });
        let jobs = matches!(a.ask, OwnerAsk::Jobs { .. });
        let hire = matches!(a.ask, OwnerAsk::Hire { .. });
        let offer = matches!(
            a.ask,
            OwnerAsk::OfferAgent { .. } | OwnerAsk::WithdrawAgent { .. }
        );
        let (mut frames, done) = if checked.is_err() {
            (Vec::new(), Err(ROLE_UNCHECKED.to_string()))
        } else if !allowed(self) {
            let why = if accountable {
                ACCOUNTABLE_ROLE
            } else if cancel {
                CANCEL_ROLE
            } else if steer {
                OWNERS_STEER
            } else if jobs {
                OWNERS_JOBS
            } else if hire {
                OWNERS_HIRE
            } else if offer {
                OWNERS_OFFER
            } else if seat {
                CHANNEL_JOIN_ROLE
            } else if matches!(a.ask, OwnerAsk::RevokeLink { .. }) {
                OWNERS_REVOKE
            } else if people {
                OWNERS_ONLY
            } else {
                OWNERS_ASK
            };
            (Vec::new(), Err(why.to_string()))
        } else {
            // As the relay says now: `allowed` refreshed the room's list.
            let lead = self
                .member(member)
                .is_some_and(|m| m.role == RoomRole::Lead);
            match &a.ask {
                // A Team lead invites at their own role or below.
                OwnerAsk::Invite { role } | OwnerAsk::Link { role, .. }
                    if lead && *role == RoomRole::Owner =>
                {
                    (Vec::new(), Err(LEAD_INVITES.into()))
                }
                OwnerAsk::Invite { role } => (
                    Vec::new(),
                    members.invite(*role).map(|(invite, secret)| {
                        Answer::Link(invite_link_role(
                            self.keyless_invite_by(&invite, &secret, Maker::Owner(member.into())),
                            *role,
                        ))
                    }),
                ),
                // Only someone in the room's list, as the relay gave it: the id goes into a
                // request the host signs, so free text could reach any of the host's routes.
                OwnerAsk::Admit { member: who } | OwnerAsk::Remove { member: who }
                    if self.member(who).is_none() =>
                {
                    (Vec::new(), Err(NOT_IN_ROOM.into()))
                }
                // Someone the host removed comes back on the host's own Admit only.
                OwnerAsk::Admit { member: who } if self.room.returned.iter().any(|r| r == who) => {
                    (Vec::new(), Err(HOST_READMITS.into()))
                }
                // Letting in someone invited as an Owner is an Owner's to do.
                OwnerAsk::Admit { member: who }
                    if lead && self.member(who).is_some_and(|m| m.role == RoomRole::Owner) =>
                {
                    (Vec::new(), Err(LEAD_ADMITS.into()))
                }
                OwnerAsk::Admit { member: who } => {
                    let (frames, done) = self.admit(who, sous, members);
                    let done = done.map(|()| Answer::Members(self.room.members.clone()));
                    (frames, done)
                }
                OwnerAsk::Remove { member: who } if who == member => (
                    Vec::new(),
                    Err("Leave the project instead of removing yourself".into()),
                ),
                // A Team lead removes Team leads, Collaborators and Viewers, never an Owner.
                OwnerAsk::Remove { member: who }
                    if lead && self.member(who).is_some_and(|m| m.role == RoomRole::Owner) =>
                {
                    (Vec::new(), Err(LEAD_REMOVES.into()))
                }
                OwnerAsk::Remove { member: who } => {
                    let asked_by = if lead { "lead" } else { "owner" };
                    let done = self
                        .remove(who, members, asked_by, Some(member))
                        .map(|()| Answer::Members(self.room.members.clone()));
                    (Vec::new(), done)
                }
                OwnerAsk::Members => (Vec::new(), Ok(Answer::Members(self.room.members.clone()))),
                OwnerAsk::Link { .. } | OwnerAsk::Links if members.links().is_none() => {
                    (Vec::new(), Err(NO_LINKS.into()))
                }
                OwnerAsk::Link { role, lasts } => {
                    let links = members.links().expect("checked above");
                    let by_role = self.member(member).map(|m| m.role);
                    let maker = Maker::Owner(member.into());
                    let now = crate::chat::now_ms();
                    let done = self.link_by(*role, *lasts, links, maker, by_role, now).map(
                        |(view, made)| {
                            if made {
                                self.log_link(member, "create", &view.id, *role, "revoke the link");
                            }
                            Answer::Links(self.link_views(lead))
                        },
                    );
                    (Vec::new(), done)
                }
                OwnerAsk::Links => {
                    let links = members.links().expect("checked above");
                    let done = self.links(links);
                    (Vec::new(), done.map(|l| Answer::Links(shown_to(lead, l))))
                }
                // A steer is a message to an agent: while those wait for the host's approval, it
                // is refused rather than let skip the line, unless the agent it names would take
                // that person's message at once (its owner put it at YOLO or lets them through).
                OwnerAsk::Steer {
                    cook,
                    text,
                    channel,
                } => {
                    let name = self.member(member).map_or("", |m| m.name.as_str());
                    let author = Author::guest(member, name);
                    let asked = Held {
                        member: member.into(),
                        id: id.into(),
                        text: text.clone(),
                        context: None,
                        canvas: None,
                        drew: None,
                        cook: Some(cook.clone()),
                        channel: channel.clone(),
                        in_private: false,
                        spell: None,
                        private_list: None,
                        logged: false,
                        hire: None,
                        offer: None,
                        held_at: None,
                        capped: None,
                        approved: None,
                        spent: None,
                    };
                    let refused = match sous.on_server() {
                        true => Some(CHAT_MOVED.to_string()),
                        false => {
                            (self.channel_refusal(member, &asked)).map(|no| no.words().to_string())
                        }
                    };
                    let passes = self.passes(member, Some(cook), sous);
                    let done = match (refused, passes) {
                        (Some(why), _) => Err(why),
                        (None, None) => Err(STEER_HELD.to_string()),
                        (None, Some(approval)) => match self.cap(&asked, sous, None) {
                            Err(why) => Err(why),
                            Ok(spent) => {
                                let mut f = self.gate_fact(&asked, &approval);
                                f.action.push_str(" (a steer)");
                                // As the steer's own entry hashes it.
                                f.input = Some(crate::audit::hash(text));
                                let placed = (self.log_gate(&[f]))
                                    .map_err(|()| NOT_LOGGED.to_string())
                                    .and_then(|()| self.place(&asked))
                                    .map_err(Undelivered::NotSent);
                                let sent = placed.and_then(|m| sous.steer(cook, text, &author, m));
                                // Nothing went, so the day keeps its place.
                                if matches!(sent, Err(Undelivered::NotSent(_))) {
                                    self.refund(spent);
                                }
                                sent.map_err(|e| e.why().to_string())
                            }
                        },
                    };
                    (Vec::new(), done.map(|e| Answer::Steered(Box::new(e))))
                }
                OwnerAsk::Cancel { message } => self.cancel_send(member, message, sous),
                // The host's own record of who is in the room says who may be Accountable, and
                // the change is made and logged under the asker's name, never a name they sent.
                // Only a task from the host's own last list: the pick is kept on the host's Mac.
                // Only a task guests were sent, after fitting: no other task's pick is read or set.
                OwnerAsk::Accountable { .. } if self.shared.is_none() || self.beads.is_none() => {
                    (Vec::new(), Err(NO_TASKS_YET.into()))
                }
                OwnerAsk::Accountable { bead, .. }
                    if !self.shared.as_ref().is_some_and(|b| b.contains(bead)) =>
                {
                    (Vec::new(), Err(NOT_A_TASK.into()))
                }
                OwnerAsk::Accountable {
                    bead,
                    name,
                    expect,
                    version,
                    member: pick,
                    expect_member,
                } => {
                    let by = self.member(member).map_or("", |m| m.name.as_str());
                    let host = sous.host_name();
                    let choices = crate::accountable::choices(&host, &self.room.members);
                    let check = crate::accountable::Expect {
                        shown: expect.as_deref(),
                        shown_id: expect_member.as_deref(),
                        version: *version,
                    };
                    let done =
                        sous.set_accountable(bead, name, pick.as_deref(), by, &choices, check);
                    // Sent again at the next round even if its hash matches the last one sent:
                    // the asker's window shows its own change until then, and a change back
                    // since must still reach it.
                    if done.is_ok() {
                        self.room.snapshots.remove("beads");
                    }
                    let name = |e: &Option<Entry>| e.as_ref().map(|e| e.name().to_string());
                    let id = |e: &Option<Entry>| e.as_ref().and_then(Entry::id).map(str::to_string);
                    let done = done.map(|c| match expect {
                        Some(_) => Answer::AccountableChange {
                            bead: bead.clone(),
                            before: name(&c.before),
                            after: name(&c.after),
                            version: c.version,
                            before_id: id(&c.before),
                            after_id: id(&c.after),
                        },
                        // An older guest reads only the picks, and only those for shared tasks go.
                        None => {
                            // Unreadable, only this task's: that guest takes the map as every pick.
                            let mut chosen: BTreeMap<String, String> = sous
                                .accountable()
                                .map(|(_, c)| c)
                                .unwrap_or_else(|| {
                                    c.after.iter().map(|a| (bead.clone(), a.clone())).collect()
                                })
                                .into_iter()
                                .map(|(b, e)| (b, e.name().to_string()))
                                .collect();
                            let shared = self.shared.as_ref();
                            chosen.retain(|b, _| shared.is_some_and(|s| s.contains(b)));
                            Answer::Accountable(chosen)
                        }
                    });
                    (Vec::new(), done)
                }
                // Made and logged under the asker's name as the host knows it, never one they sent.
                OwnerAsk::Jobs { job, after, expect } => {
                    let by = self.member(member).map_or("", |m| m.name.as_str());
                    let done = sous.set_job(job, after.clone().map(|a| *a), by, *expect);
                    // Everyone in the room sees the change at the next round.
                    if done.is_ok() {
                        self.room.snapshots.remove("agents");
                    }
                    (Vec::new(), done.map(|v| Answer::Jobs(Box::new(v))))
                }
                // Started on the host's Mac and login, as the host's own Add agents starts one;
                // the asker is named in `room-owner-actions.jsonl`, with Retire as its undo.
                OwnerAsk::Hire { name, .. } if crate::agents::check_cook(name).is_err() => {
                    (Vec::new(), Err(AGENT_NAME.into()))
                }
                OwnerAsk::Hire { name, .. } if crate::preamble::refuse_help(name).is_err() => {
                    (Vec::new(), Err(AGENT_NAME_HELP.into()))
                }
                OwnerAsk::Hire { backend, .. } if !HIRE_RUNTIMES.contains(&backend.as_str()) => {
                    (Vec::new(), Err(NOT_A_RUNTIME.into()))
                }
                // Two waiting under one name couldn't both start.
                OwnerAsk::Hire { name, .. }
                    if (self.room.held.iter())
                        .filter_map(|h| h.hire.as_ref())
                        .any(|x| x.name.eq_ignore_ascii_case(name)) =>
                {
                    (Vec::new(), Err(HIRE_NAME_WAITING.into()))
                }
                // Starts without the host's Approve, in the line approved ones wait in: one at a
                // time, and only while the Mac has room.
                OwnerAsk::Hire { name, backend } => {
                    match self.hold_hire(member, id, &reply, name, backend) {
                        Ok(()) => return self.start_unasked(member, id, sous),
                        Err(e) => (Vec::new(), Err(e)),
                    }
                }
                // An Owner's own agent runs on their Mac under their login, so it joins without the
                // host's Approve; only one the host removed waits for it.
                OwnerAsk::OfferAgent { name, .. } if crate::agents::check_cook(name).is_err() => {
                    (Vec::new(), Err(AGENT_NAME.into()))
                }
                OwnerAsk::OfferAgent { mac: Some(mac), .. } if !mac.valid() => {
                    (Vec::new(), Err("That Mac location isn't valid.".into()))
                }
                OwnerAsk::OfferAgent {
                    previous_mac: Some(id),
                    ..
                } if !crate::agent_mac::Mac::valid_id(id) => (
                    Vec::new(),
                    Err("That previous Mac location isn't valid.".into()),
                ),
                OwnerAsk::OfferAgent { runtime, .. }
                    if !OWNER_RUNTIMES.contains(&runtime.as_str()) =>
                {
                    (Vec::new(), Err(NOT_AN_AGENT_KIND.into()))
                }
                // The Concierge's handles name the host's own agent, never an Owner's.
                OwnerAsk::OfferAgent { name, .. }
                    if ["sous", "concierge"].contains(&name.to_ascii_lowercase().as_str()) =>
                {
                    (Vec::new(), Err(AGENT_NAME_RESERVED.into()))
                }
                // One already in under it is answered from the record, below.
                OwnerAsk::OfferAgent { name, .. }
                    if crate::preamble::refuse_help(name).is_err()
                        && self.owner_agent(member, name).is_none() =>
                {
                    (Vec::new(), Err(AGENT_NAME_HELP.into()))
                }
                OwnerAsk::OfferAgent { .. } if !self.running() => {
                    (Vec::new(), Err(OFFER_STOPPED.into()))
                }
                OwnerAsk::OfferAgent {
                    name,
                    runtime,
                    mac,
                    location_only: true,
                    previous_mac,
                } => {
                    let mut before = None;
                    let done = match self.room.owner_agents.iter_mut().find(|a| {
                        a.member == member
                            && a.name.eq_ignore_ascii_case(name)
                            && a.runtime == *runtime
                    }) {
                        Some(a) => {
                            // A stale report from another Mac cannot take over the location.
                            if let Some(mac) = mac.as_ref().filter(|mac| {
                                a.mac.as_ref().is_none_or(|kept| {
                                    kept.id == mac.id
                                        || previous_mac.as_deref() == Some(kept.id.as_str())
                                }) && a.mac.as_ref() != Some(mac)
                            }) {
                                before = Some(a.mac.clone());
                                a.mac = Some(mac.clone());
                            }
                            Ok(Answer::AgentJoined(a.name.clone()))
                        }
                        None => Err(NO_OFFERED_AGENT.into()),
                    };
                    if let Some(before) = before {
                        self.persist();
                        if let Some(log) = self.owner_log(member, &a.ask) {
                            log.location(before);
                        }
                    }
                    return vec![self.answer(member, id, &reply, done)];
                }
                // Already in, as this kind: answered from the record.
                OwnerAsk::OfferAgent {
                    name, runtime, mac, ..
                } if self
                    .owner_agent(member, name)
                    .is_some_and(|a| &a.runtime == runtime) =>
                {
                    if let Some(mac) = mac {
                        if let Some(a) = self
                            .room
                            .owner_agents
                            .iter_mut()
                            .find(|a| a.member == member && a.name.eq_ignore_ascii_case(name))
                        {
                            a.mac = Some(mac.clone());
                        }
                        self.persist();
                    }
                    let kept = self.owner_agent(member, name).map(|a| a.name.clone());
                    (
                        Vec::new(),
                        Ok(Answer::AgentJoined(kept.unwrap_or_default())),
                    )
                }
                OwnerAsk::OfferAgent { name, .. } if self.offer_waiting(member, name).is_some() => {
                    (Vec::new(), Err(OFFER_WAITING.into()))
                }
                OwnerAsk::OfferAgent { name, .. }
                    if self.owner_agent(member, name).is_none()
                        && (self.room.owner_agents.iter())
                            .filter(|a| a.member == member)
                            .count()
                            >= OWNER_AGENTS_MAX =>
                {
                    (Vec::new(), Err(OWNER_AGENTS_FULL.into()))
                }
                OwnerAsk::OfferAgent {
                    name, runtime, mac, ..
                } if !self.host_removed(member, name) => (
                    Vec::new(),
                    self.join_unasked(member, name, runtime, mac.clone()),
                ),
                OwnerAsk::OfferAgent { .. }
                    if (self.room.held.iter())
                        .filter(|h| h.member == member && h.offer.is_some())
                        .count()
                        >= OFFERS_WAITING_MAX =>
                {
                    (Vec::new(), Err(OFFERS_WAITING_FULL.into()))
                }
                OwnerAsk::OfferAgent {
                    name, runtime, mac, ..
                } => match self.hold_offer(member, id, &reply, name, runtime, mac.clone()) {
                    Ok(frames) => return frames,
                    Err(e) => (Vec::new(), Err(e)),
                },
                OwnerAsk::WithdrawAgent { name } => self.withdraw_agent(member, name),
                OwnerAsk::JoinChannel { channel } => {
                    (Vec::new(), self.set_joined(member, channel, true))
                }
                OwnerAsk::LeaveChannel { channel } => {
                    (Vec::new(), self.set_joined(member, channel, false))
                }
                OwnerAsk::ProjectLinks
                | OwnerAsk::LinkProject { .. }
                | OwnerAsk::UnlinkProject { .. } => {
                    let name = self.member(member).map_or("", |m| m.name.as_str());
                    let done = sous.project_links(&a.ask, member, name);
                    (Vec::new(), done.map(Answer::ProjectLinks))
                }
                // Only an id from the host's own list: it goes into a request the host signs.
                OwnerAsk::RevokeLink { link } if !self.room.links.iter().any(|l| &l.id == link) => {
                    (Vec::new(), Err(NOT_A_LINK.into()))
                }
                // A Team lead revokes only a link a Team lead made: not an Owner then, and not one
                // now. A maker who has left counts as what they were then.
                OwnerAsk::RevokeLink { link } if lead && !self.lead_made(link) => {
                    (Vec::new(), Err(LEAD_REVOKES.into()))
                }
                OwnerAsk::RevokeLink { link } => {
                    let done = self
                        .revoke_link_by(link, members, Maker::Owner(member.into()))
                        .map(|gone| {
                            if let Some(l) = gone {
                                let undo = "create a new link for this role";
                                self.log_link(member, "revoke", &l.id, l.role, undo);
                            }
                            Answer::Links(self.link_views(lead))
                        });
                    (Vec::new(), done)
                }
            }
        };
        self.log_ask(member, &a.ask, &done);
        frames.push(self.answer(member, id, &reply, done));
        frames
    }

    /// Put `member` in public channel `id`, or take them out, logged under their name as the host
    /// knows it. A private channel they aren't in answers as one that doesn't exist.
    fn set_joined(&mut self, member: &str, id: &str, join: bool) -> Result<Answer, String> {
        let by = self.member(member).map_or("", |m| m.name.as_str());
        let (dir, project) = (&self.store_dir, &self.room.project);
        let failed = |e: crate::bridge::BridgeError| match e {
            crate::bridge::BridgeError::Invalid(why) => why,
            e => {
                eprintln!("yoke: a member's join or leave of a channel: {e}");
                CHANNEL_JOIN_FAILED.to_string()
            }
        };
        let view = crate::channels::view(dir, project).map_err(failed)?;
        if !(view.channels.iter()).any(|c| c.id == id && c.open_to(member)) {
            return Err(CHANNEL_GONE.into());
        }
        let change = if join {
            crate::channels::join
        } else {
            crate::channels::leave
        };
        let view = change(dir, project, id, member, by).map_err(failed)?;
        let joined = (view.channels.iter()).any(|c| c.id == id && c.joined_by(member));
        // Handed their channels again at the next round, even when they are back to what they were
        // last told: their window shows its own change until then.
        self.room.channel_told.remove(member);
        Ok(Answer::Channel {
            channel: id.into(),
            joined,
        })
    }

    #[allow(clippy::too_many_arguments)]
    /// Start an Owner's new agent; answered by `hired` once started, which can take a while on
    /// another Mac.
    fn start_hire(
        &mut self,
        member: &str,
        id: &str,
        reply: RoomKey,
        name: &str,
        backend: &str,
        unasked: bool,
        sous: &dyn Sous,
    ) -> Vec<Frame> {
        let ask = OwnerAsk::Hire {
            name: name.into(),
            backend: backend.into(),
        };
        let outcome = std::sync::Arc::new(std::sync::Mutex::new(None));
        let started = Started {
            log: self.owner_log(member, &ask),
            name: name.into(),
            slot: std::sync::Arc::clone(&outcome),
            set: false,
        };
        let since = std::time::Instant::now();
        let permit = std::sync::Arc::new(hires::Permit::new(Some(since + self.hire_patience)));
        let lent = HirePermit(std::sync::Arc::downgrade(&permit));
        self.hiring.push(Hiring {
            member: member.into(),
            id: id.into(),
            reply,
            name: name.into(),
            outcome,
            since,
            permit,
            late: false,
            unasked,
            who: self.name_of(member),
        });
        let done = Box::new(move |done| started.finish(done));
        sous.hire_then(name, backend, lent, done);
        self.hired()
    }

    /// Keep an Owner's new agent until it has started or been turned down, its request entered in
    /// the project's audit log first; why not, when that entry can't be written.
    fn hold_hire(
        &mut self,
        member: &str,
        id: &str,
        reply: &RoomKey,
        name: &str,
        backend: &str,
    ) -> Result<(), String> {
        let runtime = if backend == "codex" {
            "Codex"
        } else {
            "Claude"
        };
        let held = Held {
            member: member.into(),
            id: id.into(),
            text: format!("Add a {runtime} agent called {name}"),
            context: None,
            canvas: None,
            drew: None,
            cook: None,
            in_private: false,
            spell: None,
            private_list: None,
            channel: None,
            logged: true,
            hire: Some(HeldHire {
                name: name.into(),
                backend: backend.into(),
                reply: reply.encode(),
                start: None,
                no_room: false,
                unchecked: false,
                entered: false,
                unasked: false,
            }),
            offer: None,
            held_at: Some(crate::chat::now_ms()),
            capped: None,
            approved: None,
            spent: None,
        };
        self.enter(&held, &Approval::Pending)
            .map_err(|()| NOT_LOGGED.to_string())?;
        self.room.held.push(held);
        self.persist();
        Ok(())
    }

    /// Whether the host removed `member`'s agent `name` (any case) and hasn't approved it since.
    fn host_removed(&self, member: &str, name: &str) -> bool {
        (self.room.removed_agents.iter())
            .any(|a| a.member == member && a.name.eq_ignore_ascii_case(name))
    }

    /// `member`'s own agent joins without the host's Approve, once the project's audit log has it.
    fn join_unasked(
        &mut self,
        member: &str,
        name: &str,
        runtime: &str,
        mac: Option<crate::agent_mac::Mac>,
    ) -> Result<Answer, String> {
        let who = self.name_of(member);
        let mut f = crate::audit::Fact::new(
            crate::chat::now_ms(),
            "join",
            format!("{who} brought their own agent {name}, which runs on their Mac"),
            crate::audit::Actor::person(&Author::guest(member, &who)),
        );
        f.agent = Some(name.into());
        self.log_gate(&[f]).map_err(|()| NOT_LOGGED.to_string())?;
        let joined = self.record_agent(member, name, runtime, mac);
        self.persist();
        Ok(joined)
    }

    /// Put `member`'s agent `name` on the project's list, in place of one by that name.
    fn record_agent(
        &mut self,
        member: &str,
        name: &str,
        runtime: &str,
        mac: Option<crate::agent_mac::Mac>,
    ) -> Answer {
        (self.room.owner_agents)
            .retain(|a| !(a.member == member && a.name.eq_ignore_ascii_case(name)));
        self.room.owner_agents.push(OwnerAgent {
            mac,
            member: member.into(),
            name: name.into(),
            runtime: runtime.into(),
            approved_at: crate::chat::now_ms(),
        });
        Answer::AgentJoined(name.into())
    }

    /// Keep an Owner's offered agent for the host's Approve or Deny, entered in the project's
    /// audit log as waiting first, as a new agent is.
    fn hold_offer(
        &mut self,
        member: &str,
        id: &str,
        reply: &RoomKey,
        name: &str,
        runtime: &str,
        mac: Option<crate::agent_mac::Mac>,
    ) -> Result<Vec<Frame>, String> {
        let held = Held {
            member: member.into(),
            id: id.into(),
            text: format!(
                "Let {name}, a {} agent on their Mac, join again",
                kind_name(runtime)
            ),
            context: None,
            canvas: None,
            drew: None,
            cook: None,
            in_private: false,
            spell: None,
            private_list: None,
            channel: None,
            logged: true,
            hire: None,
            offer: Some(HeldOffer {
                mac,
                name: name.into(),
                runtime: runtime.into(),
                reply: reply.encode(),
            }),
            held_at: Some(crate::chat::now_ms()),
            capped: None,
            approved: None,
            spent: None,
        };
        self.enter(&held, &Approval::Pending)
            .map_err(|()| NOT_LOGGED.to_string())?;
        self.room.held.push(held);
        self.persist();
        Ok(vec![self.ack(id, &Ack::Held { error: None })])
    }

    /// A held offer the host approved: the agent joins again, unless its person is no longer an
    /// Owner.
    fn release_offer(&mut self, m: &Member, h: &Held, x: &HeldOffer) -> Vec<Frame> {
        let Some(reply) = RoomKey::decode(&x.reply) else {
            let error = "the ask's reply key isn't one".to_string();
            return vec![self.finish(&m.id, &h.id, Ack::Refused { error })];
        };
        let ask = OwnerAsk::OfferAgent {
            name: x.name.clone(),
            runtime: x.runtime.clone(),
            mac: x.mac.clone(),
            location_only: false,
            previous_mac: None,
        };
        let done = if m.role != RoomRole::Owner {
            Err(OWNERS_OFFER.to_string())
        } else {
            (self.room.removed_agents)
                .retain(|a| !(a.member == m.id && a.name.eq_ignore_ascii_case(&x.name)));
            Ok(self.record_agent(&m.id, &x.name, &x.runtime, x.mac.clone()))
        };
        self.log_ask(&m.id, &ask, &done);
        vec![self.answer(&m.id, &h.id, &reply, done)]
    }

    /// `member`'s agent in the project called `name` (any case).
    fn owner_agent(&self, member: &str, name: &str) -> Option<&OwnerAgent> {
        (self.room.owner_agents.iter())
            .find(|a| a.member == member && a.name.eq_ignore_ascii_case(name))
    }

    /// Where `member`'s offer of an agent called `name` (any case) waits in `held`.
    fn offer_waiting(&self, member: &str, name: &str) -> Option<usize> {
        self.room.held.iter().position(|h| {
            h.member == member
                && h.offer
                    .as_ref()
                    .is_some_and(|x| x.name.eq_ignore_ascii_case(name))
        })
    }

    /// Owners' own agents in the project.
    pub fn owner_agents(&self) -> &[OwnerAgent] {
        &self.room.owner_agents
    }

    /// Owners' agents as the agents panel lists them: those in the project, and with `waiting` also
    /// those offered and waiting for Approve.
    pub fn shared_owner_agents(&self, waiting: bool) -> Vec<SharedOwnerAgent> {
        let owner = |member: &str| {
            self.member(member)
                .map(|m| m.name.clone())
                .unwrap_or_default()
        };
        let approved = self.room.owner_agents.iter().map(|a| SharedOwnerAgent {
            mac: a.mac.clone(),
            member: a.member.clone(),
            owner: owner(&a.member),
            name: a.name.clone(),
            runtime: a.runtime.clone(),
            waiting: false,
        });
        let offered = (self.room.held.iter()).filter(|_| waiting).filter_map(|h| {
            h.offer.as_ref().map(|x| SharedOwnerAgent {
                mac: x.mac.clone(),
                member: h.member.clone(),
                owner: owner(&h.member),
                name: x.name.clone(),
                runtime: x.runtime.clone(),
                waiting: true,
            })
        });
        approved.chain(offered).collect()
    }

    /// The host's Remove of `member`'s agent `name`, the undo of its joining: it leaves
    /// the project's agents for everyone, and a line in `room-owner-actions.jsonl` says so. The
    /// Owner can offer it again, which asks the host again.
    pub fn remove_agent(&mut self, member: &str, name: &str) -> Result<(), String> {
        if !self.running() {
            return Err(REMOVE_STOPPED.into());
        }
        let Some(gone) = self.owner_agent(member, name).cloned() else {
            return Err(NOT_OWNER_AGENT.into());
        };
        self.remove_owner_agent(member, name);
        let dir = self
            .path
            .parent()
            .and_then(Path::parent)
            .map(Path::to_path_buf);
        let line = serde_json::json!({
            "at": crate::chat::now_ms(),
            "project": self.room.project,
            "by": "host",
            "do": "remove_agent",
            "member": member,
            "name": self.member(member).map(|m| m.name.clone()),
            "agent": gone.name,
            "runtime": gone.runtime,
            "undo": format!("{} offers {} again and the owner approves it", self.name_of(member), gone.name),
        });
        let write = |dir: PathBuf| -> io::Result<()> {
            let mut f = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(dir.join("room-owner-actions.jsonl"))?;
            io::Write::write_all(&mut f, format!("{line}\n").as_bytes())
        };
        if let Some(Err(e)) = dir.map(write) {
            eprintln!("yoke: logging the host's Remove of an Owner's agent: {e}");
        }
        Ok(())
    }

    /// Take back `member`'s agent `name`: its waiting offer is closed in the audit log as
    /// withdrawn and answered, and an approved one is removed.
    fn withdraw_agent(&mut self, member: &str, name: &str) -> (Vec<Frame>, Result<Answer, String>) {
        let mut frames = Vec::new();
        let waiting = self.offer_waiting(member, name);
        if let Some(at) = waiting {
            let h = &self.room.held[at];
            if h.logged {
                let who = self.name_of(member);
                let mut f = self.gate_fact(h, &Approval::WithdrawnBy { name: who.clone() });
                f.action = format!("Withdrawn: {who} took their agent back");
                f.actor = crate::audit::Actor::person(&Author::guest(member, &who));
                if self.log_gate(&[f]).is_err() {
                    return (frames, Err(NOT_LOGGED.to_string()));
                }
            }
            let gone = self.room.held.remove(at);
            let error = OFFER_WITHDRAWN.into();
            frames.push(self.finish(member, &gone.id, Ack::Refused { error }));
        }
        let approved = self.room.owner_agents.len();
        (self.room.owner_agents)
            .retain(|a| !(a.member == member && a.name.eq_ignore_ascii_case(name)));
        if waiting.is_none() && approved == self.room.owner_agents.len() {
            return (frames, Err(NO_OFFERED_AGENT.into()));
        }
        self.persist();
        (frames, Ok(Answer::AgentWithdrawn(name.into())))
    }

    /// Remove `member`'s agent `name`, which then comes back only on the host's Approve. False
    /// when it isn't in the project.
    pub fn remove_owner_agent(&mut self, member: &str, name: &str) -> bool {
        let before = self.room.owner_agents.len();
        (self.room.owner_agents)
            .retain(|a| !(a.member == member && a.name.eq_ignore_ascii_case(name)));
        let removed = before != self.room.owner_agents.len();
        if removed {
            self.room.removed_agents.push(RemovedAgent {
                member: member.into(),
                name: name.into(),
            });
            self.persist();
        }
        removed
    }

    /// Drop the agents of anyone no longer an Owner here: removed, gone, or given
    /// another role. Their new agents still starting aren't added either.
    fn drop_unowned_agents(&mut self) {
        self.withdraw_starts();
        let members = &self.room.members;
        (self.room.owner_agents).retain(|a| {
            members
                .iter()
                .any(|m| m.id == a.member && m.role == RoomRole::Owner)
        });
    }

    /// Whether everything is running: not while the host pressed Stop. A room with no folder
    /// above it has no stop file to read, so it counts as stopped.
    fn running(&self) -> bool {
        self.rooms_parent().is_some_and(running_in)
    }

    /// An Owner's ask answered, sealed with its reply key.
    fn answer(
        &mut self,
        member: &str,
        id: &str,
        reply: &RoomKey,
        done: Result<Answer, String>,
    ) -> Frame {
        let ack = match done {
            Ok(answer) => Ack::Answered {
                reply: reply.seal(
                    Sender::Host,
                    ANSWER,
                    &self.room.room,
                    id,
                    &serde_json::to_vec(&answer).expect("serializable"),
                ),
            },
            Err(error) => Ack::Refused { error },
        };
        self.finish(member, id, ack)
    }

    /// The host's secret links as it holds them, without asking the relay how many joined, as
    /// a guest who asks may see them: a Team lead's (`lead`) leave out Owner links.
    fn link_views(&self, lead: bool) -> Vec<LinkView> {
        let now = crate::chat::now_ms();
        let all = self
            .room
            .links
            .iter()
            .filter(|l| l.live(now))
            .map(|l| self.link_view(l, None));
        shown_to(lead, all.collect())
    }

    /// A secret link an Owner made or revoked, in `room-links.jsonl` with the host's own, naming
    /// who asked. Never the link itself.
    fn log_link(&self, member: &str, action: &str, id: &str, role: RoomRole, undo: &str) {
        if let Some(dir) = self.path.parent().and_then(Path::parent) {
            crate::rooms::log_link(
                dir,
                &self.room.project,
                action,
                id,
                Some(role),
                undo,
                Some(member),
            );
        }
    }

    /// One line per Owner's ask in `room-owner-actions.jsonl`, beside `rooms/`: who asked, what,
    /// and how it went. Never the link. Remove undoes an admit; Close room withdraws invites.
    fn log_ask(&self, member: &str, ask: &OwnerAsk, done: &Result<Answer, String>) {
        if let Some(log) = self.owner_log(member, ask) {
            log.write(done);
        }
    }

    /// Where, and under whom as the host knows them, `member`'s ask is logged.
    fn owner_log(&self, member: &str, ask: &OwnerAsk) -> Option<OwnerLog> {
        Some(OwnerLog {
            dir: self.path.parent().and_then(Path::parent)?.to_path_buf(),
            project: self.room.project.clone(),
            by: member.into(),
            name: self.member(member).map(|m| m.name.clone()),
            ask: ask.clone(),
        })
    }

    /// A guest's canvas part: kept for the window if the guest is admitted and
    /// the canvas is a bead of this project.
    fn on_canvas(&mut self, member: &str, body: &str) {
        if self.room.revoked.iter().any(|r| r == member) {
            return;
        }
        let Some(role) = self.member(member).filter(|m| m.admitted).map(|m| m.role) else {
            return;
        };
        let part = match crate::canvas_room::open(&self.key, Sender::Guest, &self.room.room, body) {
            Ok(p) => p,
            Err(e) => {
                eprintln!("yoke: a canvas change from room member {member:?} was refused: {e}");
                return;
            }
        };
        if !self.beads.as_ref().is_some_and(|b| b.contains(part.bead())) {
            eprintln!("yoke: a canvas change for a bead this project doesn't have was refused");
            return;
        }
        // A Viewer may ask for a canvas (`sync1`) and its list, never change one.
        if role == RoomRole::Viewer && !matches!(part.op.as_str(), "sync1" | "list") {
            return;
        }
        crate::canvas_room::push(
            &mut self.canvas,
            Incoming {
                from: member.into(),
                role,
                part,
            },
        );
        if let Some(n) = &self.on_canvas {
            n();
        }
    }

    /// A part of a guest's Library ask. The asker is the relay's authenticated member, checked
    /// against the host's own record: any admitted guest may list and open items, and join or
    /// leave a public channel; only an Owner or Collaborator may add, confirmed with the relay as
    /// Owner asks are.
    fn on_library(
        &mut self,
        member: &str,
        body: &str,
        sous: &dyn Sous,
        members: &dyn Members,
    ) -> Vec<Frame> {
        use crate::library_room::{self as lr, Reply};
        // A relay that cannot deliver the reply must not leave an unconfirmed Library write.
        if !self.library_unicast {
            return Vec::new();
        }
        let let_in = self
            .member(member)
            .is_some_and(|m| m.admitted && !self.room.revoked.iter().any(|r| r == member));
        if !let_in {
            self.library_in.forget(member);
            self.library_budget.remove(member);
            self.channel_budget.remove(member);
            return Vec::new();
        }
        let p = match lr::open(&self.key, Sender::Guest, &self.room.room, body) {
            Ok(p) => p,
            Err(e) => {
                eprintln!("yoke: a Library part from room member {member:?} was refused: {e}");
                return Vec::new();
            }
        };
        let req = p.req.clone();
        let addressed = match p.recipient.as_deref() {
            Some(id) if id == member => true,
            Some(_) => return Vec::new(),
            None => false,
        };
        let Some(message) = self.library_in.take(member, p, std::time::Instant::now()) else {
            return Vec::new();
        };
        let mut quiet = false;
        let answer = message.and_then(|(header, payload)| {
            let ask =
                serde_json::from_slice(&header).map_err(|e| format!("{}: {e}", lr::NOT_AN_ASK))?;
            // Neither needs the Library, so they don't wait on whether it can be read.
            match ask {
                lr::Ask::CheckIn {} => {
                    quiet = true;
                    return self.check_in(member).map(Some);
                }
                lr::Ask::CheckIns {} => {
                    // Checking the asker's role reads the relay's list, which can change who is in.
                    let before = self.room.members.clone();
                    let answer = self.check_ins_for(member, members);
                    quiet = self.room.members == before;
                    return answer.map(Some);
                }
                _ => {}
            }
            let lr::Ask::Pictures { have } = ask else {
                return self
                    .library_answer(member, ask, payload, sous, members)
                    .map(Some);
            };
            let read = self.read_pictures(member, have, sous, members)?;
            self.pictures.push(PicturesAsk {
                member: member.into(),
                req: req.clone(),
                addressed,
                read,
            });
            Ok(None)
        });
        let answer = match answer {
            // `pictures_read` answers it.
            Ok(None) => return Vec::new(),
            Ok(Some(answer)) => answer,
            Err(error) => (Reply::Refused { error }, Vec::new()),
        };
        let frames = self.seal_library(member, &req, addressed, answer);
        if quiet {
            self.quiet.extend(frames);
            return Vec::new();
        }
        frames
    }

    /// The frames that carry `reply` and its bytes to `member` alone.
    fn seal_library(
        &self,
        member: &str,
        req: &str,
        addressed: bool,
        (mut reply, payload): (crate::library_room::Reply, Vec<u8>),
    ) -> Vec<Frame> {
        use crate::library_room::{self as lr, Reply};
        self.mark_lead_edits(member, &mut reply);
        let reply = reply.for_guests();
        let room = &self.room.room;
        lr::seal_reply(&self.key, room, req, member, addressed, &reply, &payload).unwrap_or_else(
            |error| {
                lr::seal_reply(
                    &self.key,
                    room,
                    req,
                    member,
                    addressed,
                    &Reply::Refused { error },
                    &[],
                )
                .unwrap_or_default()
            },
        )
    }

    /// Starts reading the agents' latest pictures for `member`, if they are an Owner let in, one
    /// read at a time for each person.
    fn read_pictures(
        &mut self,
        member: &str,
        mut have: BTreeMap<String, String>,
        sous: &dyn Sous,
        members: &dyn Members,
    ) -> Result<
        std::sync::mpsc::Receiver<Result<Vec<crate::progress_pictures::Picture>, String>>,
        String,
    > {
        use crate::library_room as lr;
        self.spend_library(member, lr::LIST_COST)?;
        self.confirm_role(
            member,
            members,
            |r| r == RoomRole::Owner,
            lr::OWNERS_PICTURES,
        )?;
        if self.pictures.iter().any(|p| p.member == member) {
            return Err(lr::PICTURES_UNREADY.into());
        }
        // Before the first list of agents is sent, whose pictures may go isn't known.
        let only = self.shown_agents().ok_or(lr::PICTURES_UNREADY)?;
        have.retain(|agent, _| only.contains(agent));
        let (tx, read) = std::sync::mpsc::channel();
        sous.pictures_then(
            have,
            only,
            Box::new(move |done| {
                let _ = tx.send(done);
            }),
        );
        Ok(read)
    }

    /// The project's agents, as the people in the room were last sent them.
    fn shown_agents(&self) -> Option<BTreeSet<String>> {
        (self.sent_agents.as_ref()).map(|(_, sent)| sent.what.names())
    }

    /// The answers to Owners' asks for the agents' pictures that have been read by now. Whoever
    /// stopped being an Owner meanwhile, or may have, gets none. The `quiet` answers go with them.
    pub fn pictures_read(&mut self) -> Vec<Frame> {
        use crate::library_room::{Reply, OWNERS_PICTURES, PICTURES_UNREADY};
        use std::sync::mpsc::TryRecvError;
        let mut frames = std::mem::take(&mut self.quiet);
        for ask in std::mem::take(&mut self.pictures) {
            let read = match ask.read.try_recv() {
                Ok(read) => read,
                Err(TryRecvError::Empty) => {
                    self.pictures.push(ask);
                    continue;
                }
                Err(TryRecvError::Disconnected) => Err(PICTURES_UNREADY.into()),
            };
            let member = ask.member.as_str();
            if self.closed || !self.let_in(member) {
                continue;
            }
            let owner = (self.member(member)).is_some_and(|m| m.role == RoomRole::Owner);
            let answer = if self.current_owners().contains(member) {
                read.and_then(|mut all| {
                    let shown = self.shown_agents().unwrap_or_default();
                    all.retain(|p| shown.contains(&p.agent));
                    let sent = serde_json::to_vec(&all).map_err(|e| e.to_string())?;
                    self.spend_library(member, sent.len() as u64)?;
                    Ok((Reply::Pictures {}, sent))
                })
            } else if owner {
                // Their record says Owner, but a change since may have been missed.
                Err(PICTURES_UNREADY.into())
            } else {
                Err(OWNERS_PICTURES.into())
            };
            let answer =
                answer.unwrap_or_else(|error: String| (Reply::Refused { error }, Vec::new()));
            frames.extend(self.seal_library(member, &ask.req, ask.addressed, answer));
        }
        frames
    }

    /// The host has the project in front of them now.
    pub fn host_checked_in(&mut self, now: u64) {
        self.check_ins.host(now);
    }

    /// `member`, who is let in, has the project in front of them now.
    fn check_in(&mut self, member: &str) -> Result<(crate::library_room::Reply, Vec<u8>), String> {
        self.spend_library(member, crate::library_room::LIST_COST)?;
        self.check_ins.member(member, crate::chat::now_ms());
        Ok((crate::library_room::Reply::CheckedIn {}, Vec::new()))
    }

    /// Who checked in, for `member` if they are still an Owner.
    fn check_ins_for(
        &mut self,
        member: &str,
        members: &dyn Members,
    ) -> Result<(crate::library_room::Reply, Vec<u8>), String> {
        use crate::library_room as lr;
        self.spend_library(member, lr::LIST_COST)?;
        self.confirm_role(
            member,
            members,
            |r| r == RoomRole::Owner,
            lr::OWNERS_CHECK_INS,
        )?;
        let ages = self.check_in_ages(crate::chat::now_ms());
        Ok((lr::Reply::CheckIns { ages }, Vec::new()))
    }

    /// How long ago the host and each person let in checked in.
    pub fn check_in_ages(&mut self, now: u64) -> CheckInAges {
        let here: BTreeSet<String> = (self.room.members.iter())
            .filter(|m| self.let_in(&m.id))
            .map(|m| m.id.clone())
            .collect();
        self.check_ins.ages(now, |id| here.contains(id))
    }

    /// Charges `member` for what answering their ask costs the host.
    fn spend_library(&mut self, member: &str, cost: u64) -> Result<(), String> {
        let budget = self.library_budget.entry(member.to_string()).or_default();
        if budget.spend(std::time::Instant::now(), cost) {
            Ok(())
        } else {
            Err(crate::library_room::TOO_MUCH.into())
        }
    }

    /// Whether a Team lead may change an item `adder` added over the room: only one someone who
    /// isn't an Owner added, not one then and not one now. An adder who has left counts as what
    /// they were then; an item added on this Mac, or before adders were kept, has none.
    fn lead_may_change(&self, adder: Option<&crate::library::RoomAdder>) -> bool {
        adder.is_some_and(|a| {
            !a.owner
                && !self
                    .member(&a.member)
                    .is_some_and(|m| m.role == RoomRole::Owner)
        })
    }

    /// Marks each item in `reply` that `member`, when a Team lead, may change, so their window
    /// offers Edit and Remove on those alone; for anyone else none is marked.
    fn mark_lead_edits(&self, member: &str, reply: &mut crate::library_room::Reply) {
        use crate::library_room::Reply;
        let lead = self
            .member(member)
            .is_some_and(|m| m.role == RoomRole::Lead);
        let items = match reply {
            Reply::Items { items } => items.iter_mut().collect(),
            Reply::Added { item } | Reply::Changed { item } => vec![item],
            _ => Vec::new(),
        };
        for item in items {
            item.lead_edit = lead && self.lead_may_change(item.room_adder.as_ref());
        }
    }

    fn library_answer(
        &mut self,
        member: &str,
        ask: crate::library_room::Ask,
        payload: Vec<u8>,
        sous: &dyn Sous,
        members: &dyn Members,
    ) -> Result<(crate::library_room::Reply, Vec<u8>), String> {
        use crate::library::{Kind, Library, NewItem};
        use crate::library_room::{Ask, Reply};
        use crate::merge_queue::Act;
        let queue = match &ask {
            Ask::Queue {} => Some(Act::Look),
            Ask::QueueJump { number } => Some(Act::Jump(*number)),
            Ask::QueueUndo { number } => Some(Act::Undo(*number)),
            _ => None,
        };
        if let Some(act) = queue {
            return self.queue_answer(member, act, sous, members);
        }
        // From a budget of its own, and whether or not the Library can be read.
        if let Ask::Channel { channel, join } = ask {
            return self.channel_answer(member, channel, join, members);
        }
        let lib = Library::of(&self.store_dir, &self.room.project).map_err(guest_library_error)?;
        // Charged before the work: what answering costs the host, not what the ask weighs.
        let cost = match &ask {
            Ask::List {} => crate::library_room::LIST_COST,
            Ask::Get { item } => lib
                .list()
                .map_err(guest_library_error)?
                .iter()
                .find(|i| &i.id == item)
                .map_or(0, |i| i.size),
            Ask::Add { .. } | Ask::Edit { .. } => payload.len() as u64,
            Ask::Remove { .. } | Ask::Restore { .. } | Ask::Channel { .. } => 0,
            Ask::Memory {} | Ask::Pictures { .. } => crate::library_room::LIST_COST,
            // Answered above.
            Ask::Queue {} | Ask::QueueJump { .. } | Ask::QueueUndo { .. } => 0,
            // `on_library` answers these.
            Ask::CheckIn {} | Ask::CheckIns {} => {
                return Err(crate::library_room::OTHER_REPLY.into())
            }
        };
        self.spend_library(member, cost)?;
        // After the charge, so a refused ask still costs what checking it does.
        if let Some(item) = ask.changes() {
            self.confirm_role(
                member,
                members,
                |r| matches!(r, RoomRole::Owner | RoomRole::Lead),
                crate::library_room::OWNERS_EDIT,
            )?;
            // A Team lead changes only what someone who isn't an Owner added over the room: not
            // one then, and not one now. An adder who has left counts as what they were then.
            if self
                .member(member)
                .is_some_and(|m| m.role == RoomRole::Lead)
            {
                let adder = lib.room_adder(item).map_err(guest_library_error)?;
                if !self.lead_may_change(adder.as_ref()) {
                    return Err(crate::library_room::LEAD_EDIT.into());
                }
            }
        }
        let by = self
            .member(member)
            .map_or_else(|| member.to_string(), |m| m.name.clone());
        match ask {
            // `read_pictures` takes these, as reading them can be slow.
            Ask::Pictures { .. } => Err(crate::library_room::PICTURES_UNREADY.into()),
            Ask::CheckIn {} | Ask::CheckIns {} => Err(crate::library_room::OTHER_REPLY.into()),
            Ask::Memory {} => {
                self.confirm_role(
                    member,
                    members,
                    |r| r == RoomRole::Owner,
                    crate::library_room::OWNERS_MEMORY,
                )?;
                if !memory_on(&self.store_dir, &self.room.project)? {
                    return Err(MEMORY_OFF.into());
                }
                let dir = (self.memory_dir)(&self.store_dir).map_err(|e| {
                    eprintln!("yoke: an Owner's Memory ask found no Memory folder: {e}");
                    MEMORY_UNREADY.to_string()
                })?;
                let hidden = self.hidden_from(member).map_err(|e| {
                    eprintln!("yoke: an Owner's Memory ask: the channels can't be read: {e}");
                    MEMORY_UNREADY.to_string()
                })?;
                let project = &self.room.project;
                let moments = crate::library_room::memory_for_guest(&dir, project, &hidden);
                Ok((Reply::Memory { moments }, Vec::new()))
            }
            Ask::Queue {} | Ask::QueueJump { .. } | Ask::QueueUndo { .. } => {
                Err(crate::library_room::NOT_AN_ASK.into())
            }
            Ask::List {} => Ok((
                Reply::Items {
                    items: lib.list().map_err(guest_library_error)?,
                },
                Vec::new(),
            )),
            Ask::Get { item } => {
                let (mime, bytes) = lib.bytes(&item).map_err(guest_library_error)?;
                Ok((Reply::Content { mime }, bytes))
            }
            Ask::Add {
                kind,
                title,
                mime,
                url,
                card,
                follows,
            } => {
                self.confirm_role(
                    member,
                    members,
                    |r| matches!(r, RoomRole::Owner | RoomRole::Lead | RoomRole::Collaborator),
                    VIEWER_ONLY,
                )?;
                let (held, kept) = lib
                    .held(crate::chat::now_ms())
                    .map_err(guest_library_error)?;
                crate::library_room::room_for_guest_add(&held, kept, payload.len())?;
                let mut new = NewItem {
                    kind: Some(kind),
                    title,
                    mime,
                    url,
                    card,
                    follows,
                    ..NewItem::default()
                };
                match kind {
                    Kind::Url => {}
                    Kind::Text => {
                        new.text = Some(
                            String::from_utf8(payload)
                                .map_err(|_| "That text isn't readable.".to_string())?,
                        )
                    }
                    Kind::File | Kind::Audio => {
                        use base64::Engine;
                        new.data = Some(base64::engine::general_purpose::STANDARD.encode(payload))
                    }
                }
                let adder = crate::library::RoomAdder {
                    member: member.into(),
                    owner: self
                        .member(member)
                        .is_some_and(|m| m.role == RoomRole::Owner),
                };
                let item = Library::add_from_room_for(
                    &self.store_dir,
                    &self.room.project,
                    new,
                    &by,
                    adder,
                    crate::chat::now_ms(),
                )
                .map_err(guest_library_error)?;
                Ok((Reply::Added { item }, Vec::new()))
            }
            Ask::Edit {
                item,
                title,
                words,
                labels,
                expected,
            } => {
                let text = if words {
                    Some(
                        String::from_utf8(payload)
                            .map_err(|_| "That text isn't readable.".to_string())?,
                    )
                } else {
                    None
                };
                if let Some(t) = &text {
                    // New words count against the cap guests' adds keep under, all of them: the
                    // old words stay on disk a day for Undo.
                    let (held, kept) = lib
                        .held(crate::chat::now_ms())
                        .map_err(guest_library_error)?;
                    crate::library_room::room_for_guest_bytes(&held, kept, t.len() as u64)?;
                }
                let change = crate::library::Edit {
                    title,
                    text,
                    labels,
                    expected,
                };
                let item = lib
                    .edit_from_room(&item, change, &by, crate::chat::now_ms())
                    .map_err(guest_library_error)?;
                Ok((Reply::Changed { item }, Vec::new()))
            }
            Ask::Remove { item } => {
                let item = lib
                    .remove(&item, &by, crate::chat::now_ms())
                    .map_err(guest_library_error)?;
                Ok((Reply::Changed { item }, Vec::new()))
            }
            Ask::Restore { item, edit } => {
                let now = crate::chat::now_ms();
                let item = match edit {
                    Some(edit) => lib.undo_edit(&item, edit, &by, now, true),
                    None => lib.restore(&item, &by, now),
                }
                .map_err(guest_library_error)?;
                Ok((Reply::Changed { item }, Vec::new()))
            }
            Ask::Channel { .. } => unreachable!("answered before the Library is opened"),
        }
    }

    /// `member` joins or leaves public channel `channel`, once the relay says they are still let
    /// in. Logged as the same ask in a message is.
    fn channel_answer(
        &mut self,
        member: &str,
        channel: String,
        join: bool,
        members: &dyn Members,
    ) -> Result<(crate::library_room::Reply, Vec<u8>), String> {
        // Charged first, so a refused ask still costs what checking it does.
        if !self
            .channel_budget
            .entry(member.to_string())
            .or_default()
            .spend(std::time::Instant::now(), crate::library_room::CHANNEL_COST)
        {
            return Err(crate::library_room::TOO_MANY_JOINS.into());
        }
        // An ask in parts can be far longer than a message, and its log line is kept.
        if channel.len() > CHANNEL_ID_MAX {
            return Err(CHANNEL_GONE.into());
        }
        let done = self
            .confirm_role(member, members, |_| true, CHANNEL_JOIN_ROLE)
            .and_then(|()| self.set_joined(member, &channel, join));
        let ask = if join {
            OwnerAsk::JoinChannel { channel }
        } else {
            OwnerAsk::LeaveChannel { channel }
        };
        self.log_ask(member, &ask, &done);
        self.persist();
        match done? {
            Answer::Channel { channel, joined } => Ok((
                crate::library_room::Reply::Channel { channel, joined },
                Vec::new(),
            )),
            _ => Err(CHANNEL_JOIN_FAILED.into()),
        }
    }

    /// The project's merge queue for `member`, who is let in; only an Owner may change it.
    fn queue_answer(
        &mut self,
        member: &str,
        act: crate::merge_queue::Act,
        sous: &dyn Sous,
        members: &dyn Members,
    ) -> Result<(crate::library_room::Reply, Vec<u8>), String> {
        let spent = self
            .library_budget
            .entry(member.to_string())
            .or_default()
            .spend(std::time::Instant::now(), 0);
        if !spent {
            return Err("That's a lot at once; try again in a little while".into());
        }
        if act != crate::merge_queue::Act::Look {
            let refusal = crate::merge_queue::OWNERS_ONLY;
            self.confirm_role(member, members, |r| r == RoomRole::Owner, refusal)?;
        }
        let by = crate::merge_queue::Asker {
            name: self
                .member(member)
                .map_or_else(String::new, |m| m.name.clone()),
            member: Some(member.into()),
        };
        let view = sous.merge_queue(act, &by)?.for_members();
        Ok((crate::library_room::Reply::Queue { view }, Vec::new()))
    }

    /// Whether `member` may ask for something only some roles may: by the host's own record
    /// (admitted, a role `allowed` takes), then by the relay's word as of now, in case the
    /// host changed their role since, then by the record again. Refused with `refusal`.
    fn confirm_role(
        &mut self,
        member: &str,
        members: &dyn Members,
        allowed: fn(RoomRole) -> bool,
        refusal: &str,
    ) -> Result<(), String> {
        let may = |m: &Member| m.admitted && allowed(m.role);
        if !self.member(member).is_some_and(may) {
            return Err(refusal.into());
        }
        let roster = members.list().map_err(|e| {
            eprintln!("yoke: checking a guest's role with the relay: {e}");
            ROLE_UNCHECKED.to_string()
        })?;
        let confirmed = roster.iter().find(|m| m.id == member).is_some_and(may);
        self.merge(roster);
        if !confirmed || !self.member(member).is_some_and(may) {
            return Err(refusal.into());
        }
        Ok(())
    }

    /// A guest's cursor: kept for the window and passed on to every guest, named
    /// as the host knows them, if the guest is admitted and the canvas is a bead of
    /// this project. One that can't be read is dropped without a word: the next
    /// comes within seconds. Past ten a second it is dropped unopened, unless it
    /// may be the one that says the guest left every canvas, which is sent once.
    fn on_cursor(&mut self, member: &str, body: &str) -> Vec<Frame> {
        let Some(name) = self
            .member(member)
            .filter(|m| m.admitted && !self.room.revoked.iter().any(|r| r == member))
            .map(|m| m.name.clone())
        else {
            return Vec::new();
        };
        // Before opening it: a guest sending faster costs the host no decryption.
        let now = std::time::Instant::now();
        let (early, was_on) = self
            .cursor_at
            .get(member)
            .map_or((false, false), |(t, on)| {
                (now.duration_since(*t) < crate::canvas_room::CURSOR_GAP, *on)
            });
        // Too soon, and it can't be a guest on a canvas leaving it: a leave after
        // a leave says nothing, and one longer than a leave is a cursor.
        if early && (!was_on || body.len() > LEFT_MAX) {
            return Vec::new();
        }
        let cursor = match self
            .key
            .open(Sender::Guest, "presence", &self.room.room, body)
        {
            Ok((id, plain)) if id == crate::canvas_room::CURSOR_ID => {
                match serde_json::from_slice::<Cursor>(&plain) {
                    Ok(c) if c.check().is_ok() => c,
                    _ => return Vec::new(),
                }
            }
            _ => return Vec::new(),
        };
        if early && cursor.doc.is_some() {
            return Vec::new();
        }
        if cursor
            .bead()
            .is_some_and(|b| !self.beads.as_ref().is_some_and(|all| all.contains(b)))
        {
            return Vec::new();
        }
        self.cursor_at
            .insert(member.into(), (now, cursor.doc.is_some()));
        let seen = Seen {
            from: member.into(),
            name,
            cursor,
        };
        self.cursors.retain(|c| c.from != member);
        self.cursors.push(seen.clone());
        if let Some(n) = &self.on_canvas {
            n();
        }
        vec![crate::canvas_room::seal_cursor(
            &self.key,
            Sender::Host,
            &self.room.room,
            &seen,
        )]
    }

    /// The Sends to agents that are in the thread already, since Yoke quit while sending them:
    /// their senders hear how they stand.
    fn settle_canvases(&mut self, sous: &dyn Sous) -> Vec<Frame> {
        let mut frames = Vec::new();
        for h in self.room.asking.clone() {
            let Some(ack) = self.went_as(&h, sous) else {
                continue;
            };
            (self.room.asking).retain(|a| !(a.member == h.member && a.id == h.id));
            if matches!(ack, Ack::Refused { .. }) {
                self.owed.borrow_mut().extend(h.spent);
            }
            frames.push(self.finish(&h.member, &h.id, ack));
        }
        if !frames.is_empty() {
            self.persist();
        }
        frames
    }

    /// `take_canvas` for the window, and the frames for the Sends settled first: it writes a
    /// snapshot and a comment for each it is offered.
    pub fn offer_canvas(&mut self, sous: &dyn Sous) -> (HostTake, Vec<Frame>) {
        let settled = self.settle_canvases(sous);
        (self.take_canvas(), settled)
    }

    /// Canvas parts and the newest cursors from guests since the last call.
    pub(crate) fn take_canvas(&mut self) -> HostTake {
        self.take_canvas_at(std::time::Instant::now())
    }

    fn take_canvas_at(&mut self, now: std::time::Instant) -> HostTake {
        // One the window took but never answered (it reloaded, say) is offered again.
        let due = |at: Option<&std::time::Instant>| {
            at.is_none_or(|t| now.duration_since(*t) >= OFFER_AGAIN)
        };
        let asks: Vec<CanvasAsk> = self
            .room
            .asking
            .iter()
            .filter(|h| due(self.offered.get(&(h.member.clone(), h.id.clone()))))
            .filter_map(|h| self.asked(&h.member, &h.id).ok())
            .collect();
        for a in &asks {
            self.offered.insert((a.member.clone(), a.id.clone()), now);
        }
        HostTake {
            parts: std::mem::take(&mut self.canvas),
            cursors: std::mem::take(&mut self.cursors),
            asks,
        }
    }

    /// Whether a guest's Send to agents waits for the host's window to take its snapshot.
    pub(crate) fn waits_for_window(&self) -> bool {
        !self.room.asking.is_empty()
    }

    /// A guest's Send to agents still waiting for the window: who asked, and for which canvas.
    pub fn asked(&self, member: &str, id: &str) -> Result<CanvasAsk, String> {
        self.room
            .asking
            .iter()
            .find(|h| h.member == member && h.id == id)
            .and_then(|h| {
                let (c, m) = (h.canvas.as_ref()?, self.member(&h.member)?);
                Some(CanvasAsk {
                    member: h.member.clone(),
                    name: m.name.clone(),
                    id: h.id.clone(),
                    bead: c.bead.clone(),
                    canvas: c.canvas.clone(),
                    drew: h.drew.clone(),
                })
            })
            .ok_or_else(|| "that Send to agents was already answered".into())
    }

    /// The window's answer to a guest's Send to agents: the snapshot's folder (and whether it
    /// has a picture), which is ticketed as the guest, or why there is none.
    pub fn canvas_answered(
        &mut self,
        member: &str,
        id: &str,
        answer: Result<(String, bool), String>,
        sous: &dyn Sous,
    ) -> (Vec<Frame>, Result<(), String>) {
        let Some(at) = self
            .room
            .asking
            .iter()
            .position(|h| h.member == member && h.id == id)
        else {
            return (
                Vec::new(),
                Err("that Send to agents was already answered".into()),
            );
        };
        // Kept until it has gone, since the room is saved on the way: a restart then offers it again.
        let h = self.room.asking[at].clone();
        let mut spent = h.spent.clone();
        self.offered.remove(&(h.member.clone(), h.id.clone()));
        let (frames, result) = match (answer, self.member(member).cloned()) {
            (Err(error), _) => (
                vec![self.finish(
                    member,
                    id,
                    Ack::Refused {
                        error: error.clone(),
                    },
                )],
                Err(error),
            ),
            (Ok(_), None) => (Vec::new(), Err("they're no longer in the project".into())),
            (Ok((dir, picture)), Some(m)) => {
                let bead = h.canvas.as_ref().map_or("", |c| c.bead.as_str());
                let ticket = Held {
                    text: canvas_ticket(bead, &dir, picture),
                    context: None,
                    canvas: None,
                    drew: None,
                    cook: None,
                    channel: None,
                    ..h
                };
                match self.deliver(&m, &ticket, sous, true, None, None) {
                    Ok(f) => {
                        spent = None;
                        (f.into_iter().collect(), Ok(()))
                    }
                    Err(e) => {
                        // It may have gone, so it stays counted.
                        if matches!(e, Undelivered::Unsure(_)) {
                            spent = None;
                        }
                        let why = match e.why() {
                            CHAT_MOVED => "this project's chat moved to its server",
                            why => why,
                        };
                        let told = format!(
                            "{}'s canvas was saved in {dir}/, but the Concierge wasn't told ({why})",
                            m.name
                        );
                        (vec![self.finish(member, id, e.ack())], Err(told))
                    }
                }
            }
        };
        (self.room.asking).retain(|a| !(a.member == member && a.id == id));
        self.owed.borrow_mut().extend(spent);
        self.persist();
        (frames, result)
    }

    /// Forget the canvases `member` sent that the window hasn't answered: they never go, so
    /// the next save gives back their places in the day.
    fn drop_asking(&mut self, member: &str) {
        let (gone, kept): (Vec<_>, Vec<_>) = std::mem::take(&mut self.room.asking)
            .into_iter()
            .partition(|h| h.member == member);
        self.room.asking = kept;
        self.owe(gone);
    }

    /// The places of canvases the window won't answer now, for the next save to give back. One
    /// Yoke quit while sending may have gone, so it stays counted.
    fn owe(&self, gone: Vec<Held>) {
        let going = |h: &Held| {
            let mut going = self.room.going.iter();
            going.any(|g| g.member == h.member && g.id == h.id)
        };
        let unsent = gone.into_iter().filter(|h| !going(h));
        (self.owed.borrow_mut()).extend(unsent.filter_map(|h| h.spent));
    }

    /// The host's own cursor, sealed for every guest.
    pub fn cursor_frame(&self, c: &Cursor) -> Result<Frame, String> {
        if self.closed {
            return Err("this project isn't shared".into());
        }
        c.check()?;
        Ok(crate::canvas_room::seal_cursor(
            &self.key,
            Sender::Host,
            &self.room.room,
            &Seen {
                from: HOST.into(),
                name: "Owner".into(),
                cursor: c.clone(),
            },
        ))
    }

    /// A canvas part from the host's window, sealed for every guest.
    pub fn canvas_frame(&self, p: &Part) -> Result<Frame, String> {
        if self.closed {
            return Err("this project isn't shared".into());
        }
        crate::canvas_room::seal(&self.key, Sender::Host, &self.room.room, p)
    }

    pub fn set_canvas_notify(&mut self, n: CanvasNotify) {
        self.on_canvas = Some(n);
    }

    fn member(&self, id: &str) -> Option<&Member> {
        self.room.members.iter().find(|m| m.id == id)
    }

    /// An invited person the host has let in and not removed: who may have direct messages.
    fn let_in(&self, id: &str) -> bool {
        self.member(id)
            .is_some_and(|m| m.admitted && !self.room.revoked.iter().any(|r| r == id))
    }

    /// Each Viewer let in, by id and name, for the project's other people to @mention. One whose
    /// name is an email address, or who has none, is left out: an address goes to no one. They
    /// take at most `VIEWERS_BYTES` of the frame, whatever their names' length: the rest of it is
    /// the tasks'. One that doesn't fit is skipped, so an endless name hides no one else.
    fn viewer_names(&self) -> Vec<Entry> {
        // Each takes a comma too; the list has one bracket more than the last one's comma pays for.
        let mut left = VIEWERS_BYTES - 1;
        (self.room.members.iter())
            .filter(|m| m.role == RoomRole::Viewer && self.let_in(&m.id))
            .map(|m| (m, m.name.trim()))
            .filter(|(_, name)| !name.is_empty() && *name != NO_NAME && !holds_address(name))
            .map(|(m, name)| Entry::Person {
                id: m.id.clone(),
                name: name.into(),
            })
            .filter(|e| {
                let size = serde_json::to_string(e).map_or(usize::MAX, |s| s.len() + 1);
                let fits = size <= left;
                if fits {
                    left -= size;
                }
                fits
            })
            .collect()
    }

    /// Whether `member`, whose `message` to `cook` (the lead for none) is saved but hasn't gone, may
    /// still send it: let in, not a Viewer, and able to read the channel it is in, which holds
    /// that agent.
    pub(crate) fn may_send(&self, member: &str, message: &str, cook: Option<&str>) -> bool {
        if self.room.item_shares_only
            || !self.let_in(member)
            || !(self.member(member)).is_some_and(|m| m.role != RoomRole::Viewer)
        {
            return false;
        }
        let Ok(view) = crate::channels::view(&self.store_dir, &self.room.project) else {
            return false;
        };
        let Some(id) = view.placed.get(message) else {
            return true;
        };
        (view.channels.iter())
            .any(|c| c.id == *id && c.open_to(member) && c.refusal(cook).is_none())
    }

    /// The people let in whose Yoke has said it can read private channels; `None` until the relay
    /// is known to carry both that and those channels, as silence says nothing before.
    pub fn channel_readers(&self) -> Option<Vec<String>> {
        let all = self.room.channel_readers.iter();
        (self.dm_relay && self.channel_relay)
            .then(|| all.filter(|m| self.let_in(m)).cloned().collect())
    }

    /// This Mac's copy of the project's direct messages.
    pub fn dms(&self) -> crate::dm::Store {
        crate::dm::Store::new(&self.store_dir, &self.room.project)
    }

    /// The host's own member id, once the relay has said it.
    pub fn me(&self) -> Option<&str> {
        self.me.as_deref()
    }

    /// A direct message from the host to `to`: kept here, and the frame that carries it.
    pub fn dm(&mut self, to: &str, text: &str, picture: Option<String>) -> Result<Frame, String> {
        use crate::dm;
        if self.closed || self.cut_off {
            return Err(dm::NO_RELAY.into());
        }
        let me = match (&self.me, self.dm_relay) {
            (Some(me), true) => me.clone(),
            _ => return Err(dm::NO_RELAY.into()),
        };
        if !self.let_in(to) {
            return Err(dm::NOT_MEMBER.into());
        }
        let now = crate::chat::now_ms();
        let m = dm::compose(&me, to, text, now)?.with_picture(picture)?;
        self.dms().keep(&me, &m, now).map_err(|e| e.to_string())?;
        Ok(dm::seal(
            &self.key,
            Sender::Host,
            &self.room.room,
            &dm::Sealed::Message(m),
        ))
    }

    /// The host's own message `id` to `to` again, for one not delivered: the other Mac keeps it
    /// once and answers with a receipt either way.
    pub fn dm_again(&mut self, to: &str, id: &str) -> Result<Frame, String> {
        use crate::dm;
        let me = match (&self.me, self.dm_relay, self.closed || self.cut_off) {
            (Some(me), true, false) => me.clone(),
            _ => return Err(dm::NO_RELAY.into()),
        };
        if !self.let_in(to) {
            return Err(dm::NOT_MEMBER.into());
        }
        let m = self
            .dms()
            .sent(&me, to, id)
            .map_err(|e| e.to_string())?
            .ok_or(dm::NO_SUCH)?;
        Ok(dm::seal(
            &self.key,
            Sender::Host,
            &self.room.room,
            &dm::Sealed::Message(m),
        ))
    }

    /// A direct message, or a receipt for one, from an invited person to the host.
    fn on_dm(&mut self, from: &str, body: &str, sous: &dyn Sous) -> Vec<Frame> {
        use crate::dm;
        let Some(me) = self.me.clone() else {
            return Vec::new();
        };
        if !self.let_in(from) {
            return Vec::new();
        }
        let store = self.dms();
        match dm::open(&self.key, Sender::Guest, &self.room.room, from, &me, body) {
            Ok(dm::Sealed::Message(m)) => {
                // A Viewer only answers: their first word to the host waits for the host's.
                let viewer = self
                    .member(from)
                    .is_some_and(|m| m.role == RoomRole::Viewer);
                if viewer && !store.wrote_to(&me, from).unwrap_or(false) {
                    eprintln!("yoke: refused a Viewer's direct message that answers nothing");
                    return Vec::new();
                }
                let receipt = match store.take(&me, &m, crate::chat::now_ms()) {
                    Ok(receipt) => receipt,
                    Err(e) => {
                        eprintln!("yoke: keeping a direct message: {e}");
                        return Vec::new();
                    }
                };
                vec![dm::seal(&self.key, Sender::Host, &self.room.room, &receipt)]
            }
            Ok(dm::Sealed::Receipt { of, picture, .. }) => {
                if let Err(e) = store.delivered(&me, from, &of, picture) {
                    eprintln!("yoke: noting a direct message delivered: {e}");
                }
                Vec::new()
            }
            Ok(dm::Sealed::Reads { asks, browser, .. }) => {
                let reads = self.room.channel_readers.insert(from.into());
                // One who went back to an older Yoke doesn't take them any more. A browser is signed
                // in as the same member, beside their Mac, and changes nothing here.
                let changed = match (browser, asks) {
                    (true, _) => false,
                    (false, true) => self.room.ask_refusers.remove(from),
                    (false, false) => self.room.ask_refusers.insert(from.into()),
                };
                if reads || changed {
                    self.persist();
                }
                if asks && !browser {
                    self.resend_unheard(from);
                }
                Vec::new()
            }
            Ok(dm::Sealed::Stands {
                id, agent, state, ..
            }) => self.on_stands(from, &id, &agent, state, sous),
            // Only the host's app sends these.
            Ok(
                dm::Sealed::Moved { .. }
                | dm::Sealed::Channels { .. }
                | dm::Sealed::Ask(_)
                | dm::Sealed::Heard { .. }
                | dm::Sealed::Halt { .. },
            ) => Vec::new(),
            // This app can't join a call yet.
            Ok(dm::Sealed::CallKey(_)) => Vec::new(),
            Err(e) => {
                eprintln!("yoke: a direct message from room member {from:?} was refused: {e}");
                Vec::new()
            }
        }
    }

    /// Take in the relay's member list: new members (not admitted), names, and who stopped waiting.
    pub fn refresh(&mut self, members: &dyn Members) -> Result<(), String> {
        self.merge(members.list()?);
        self.resend_removals(members);
        Ok(())
    }

    /// Remove again each removed member the relay hasn't said it recorded, after a member read
    /// (so someone back through an invite is no longer among them), and never while everything
    /// is stopped.
    fn resend_removals(&mut self, members: &dyn Members) {
        let unrecorded: Vec<String> = (self.room.revoked.iter())
            .filter(|r| !self.room.recorded.contains(r))
            .cloned()
            .collect();
        if unrecorded.is_empty() || !self.running() {
            return;
        }
        for id in unrecorded {
            let said = members.revoke(&id);
            self.log_removal(&id, "resend", None, &said);
            if said == Ok(true) {
                self.room.recorded.push(id);
            }
        }
        self.persist();
    }

    /// The folder that holds `rooms/`.
    fn rooms_parent(&self) -> Option<&Path> {
        self.path.parent().and_then(Path::parent)
    }

    /// One line in `room-removals.jsonl`, beside `rooms/`, for each removal asked of the relay:
    /// who asked (`host`, `owner` with their member id, `close` when the room is closed, or
    /// `resend`) and what the relay said.
    fn log_removal(
        &self,
        member: &str,
        asked_by: &str,
        owner: Option<&str>,
        said: &Result<bool, String>,
    ) {
        let Some(dir) = self.rooms_parent() else {
            return;
        };
        let line = serde_json::json!({
            "at": crate::chat::now_ms(),
            "project": self.room.project,
            "member": member,
            "asked_by": asked_by,
            "owner": owner,
            "recorded": said.as_ref().ok(),
            "error": said.as_ref().err(),
        });
        let write = || -> io::Result<()> {
            let mut f = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(dir.join("room-removals.jsonl"))?;
            io::Write::write_all(&mut f, format!("{line}\n").as_bytes())
        };
        if let Err(e) = write() {
            eprintln!("yoke: logging a removal: {e}");
        }
    }

    /// Take in a member list read from the relay.
    pub fn merge(&mut self, list: Vec<Member>) {
        self.merge_read(list, self.changes);
    }

    /// How many changes to the members this app has seen, for `merge_read`.
    pub fn changes(&self) -> u64 {
        self.changes
    }

    /// Take in a member list read without the room held, after `changes()` gave `before`. A
    /// change since then may postdate the read, so the list's word that someone is back waits
    /// for the next one. Someone listed after a removal the relay never recorded is back too: it
    /// took them off its list then, and marks as `returning` only those whose removal it recorded.
    /// Someone it lists as waiting waits here too: a leave this Mac missed, and a single-use
    /// invite since, left them let in here alone.
    pub fn merge_read(&mut self, list: Vec<Member>, before: u64) {
        let fresh = self.changes == before;
        if fresh {
            self.drop_waiting_not_in(&list, crate::chat::now_ms());
        }
        self.write_members_read(&list, fresh);
        self.take_in(list, fresh, true);
    }

    /// Applies the relay's whole member list to the room; `fresh` when no removal raced its read.
    /// Without `new_too` it brings in nobody the room doesn't have.
    fn take_in(&mut self, list: Vec<Member>, fresh: bool, new_too: bool) {
        // A list that raced a removal doesn't mark anyone it has as waiting here, so they are
        // left out by this instead.
        let unlisted: Vec<String> = (self.room.members.iter())
            .filter(|m| !list.iter().any(|l| l.id == m.id && (l.admitted || fresh)))
            .map(|m| m.id.clone())
            .collect();
        if fresh && !self.still_moving(crate::chat::now_ms()) {
            let (dir, project) = (&self.store_dir, &self.room.project);
            crate::project_links::admins_changed(dir, project, |id| {
                !unlisted.iter().any(|u| u == id)
            });
        }
        self.unlisted = Some(unlisted);
        let known: Vec<String> = self.room.members.iter().map(|m| m.id.clone()).collect();
        if fresh {
            for id in std::mem::take(&mut self.unchecked_leaves) {
                if !list.iter().any(|m| m.id == id && m.admitted) {
                    self.gone(&id);
                }
            }
            self.note_missing(&list, crate::chat::now_ms() / 1000);
        }
        for m in list {
            if !new_too && !known.contains(&m.id) {
                continue;
            }
            let unrecorded =
                self.room.revoked.contains(&m.id) && !self.room.recorded.contains(&m.id);
            if (m.returning || unrecorded) && fresh {
                self.came_back(&m.id);
            }
            self.came_in(&m.id, m.joined);
            self.joined(&m.id, &m.name, m.photo, m.role);
            if fresh && !m.admitted {
                if self.member(&m.id).is_some_and(|x| x.admitted) {
                    // They left, and nobody told this Mac (`merge_read`).
                    self.owe_nothing(&m.id);
                }
                if let Some(x) = self.room.members.iter_mut().find(|x| x.id == m.id) {
                    x.admitted = false;
                }
            }
        }
        self.persist();
    }

    /// Whether the room this one was moved from still sends people on, so one missing here may only
    /// not have come yet.
    fn still_moving(&self, now: u64) -> bool {
        let moved = self.room.moved_from.as_ref();
        moved.is_some_and(|f| now.saturating_sub(f.at) < MOVED_FORWARD_MS)
    }

    /// Someone waiting whom the relay's member `list` doesn't name has left, though the frame saying
    /// so may have aged out while the host was away. Only for a list no change raced: one read
    /// before someone joined can't name them. Anyone let in stays, listed or not. So does everyone
    /// while the room this one was moved from still sends people on: they may not have come yet.
    fn drop_waiting_not_in(&mut self, list: &[Member], now: u64) {
        if self.still_moving(now) {
            return;
        }
        let out: Vec<Member> = (self.room.members.iter())
            .filter(|m| !m.admitted && !list.iter().any(|l| l.id == m.id))
            .cloned()
            .collect();
        for m in out {
            // Not `gone`: how they went isn't known, so if the relay had let them in,
            // `note_missing` must still find them missing.
            self.drop_member(&m.id);
            self.dropped_waiting.push(m);
        }
    }

    /// Keep this read of the relay's member list in `members_path`, so someone on the Mac (an agent
    /// sorting out who is in the room) can see what the relay says without the host's sign-in.
    fn write_members_read(&self, list: &[Member], fresh: bool) {
        use std::os::unix::fs::OpenOptionsExt;
        let Some(dir) = self.rooms_parent() else {
            return;
        };
        if self.closed {
            return;
        }
        let read = MembersRead {
            project: &self.room.project,
            room: &self.room.room,
            read_at: crate::chat::now_ms(),
            raced_a_change: !fresh,
            relay: (list.iter())
                .map(|m| ListedMember {
                    id: &m.id,
                    name: &m.name,
                    role: m.role,
                    admitted: m.admitted,
                    returning: m.returning,
                })
                .collect(),
            removed: (self.room.revoked.iter())
                .map(|id| RemovedMember {
                    id,
                    relay_recorded: self.room.recorded.contains(id),
                })
                .collect(),
        };
        let path = members_path(dir, &self.room.project);
        let tmp = path.with_extension("tmp");
        let write = || -> io::Result<()> {
            std::fs::create_dir_all(path.parent().expect("a folder"))?;
            // A copy left by a failed write may have other permissions, which truncating keeps.
            let _ = std::fs::remove_file(&tmp);
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(&tmp)?;
            let text = serde_json::to_string_pretty(&read).map_err(io::Error::other)?;
            io::Write::write_all(&mut f, text.as_bytes())?;
            std::fs::rename(&tmp, &path)
        };
        if let Err(e) = write() {
            let _ = std::fs::remove_file(&tmp);
            eprintln!("yoke: keeping {}'s member list: {e}", self.room.project);
        }
    }

    /// The relay says someone the host removed redeemed an invite since: they show again, and
    /// wait for the host's own Admit, unless a reusable link let them in (see `on_frame`).
    fn came_back(&mut self, id: &str) {
        self.check_ins.forget(id);
        self.room.revoked.retain(|r| r != id);
        // A removal whose answer was lost left them admitted here: they wait like the rest.
        if let Some(m) = self.room.members.iter_mut().find(|m| m.id == id) {
            m.admitted = false;
        }
        if !self.room.returned.iter().any(|r| r == id) {
            self.owe_nothing(id);
            self.room.returned.push(id.into());
        }
    }

    /// Whether the relay's word that a member came in admitted is the host's own: `invite`, the
    /// link the relay says they used, is a live reusable link of the host's for exactly their role,
    /// one that hasn't run out. Only the relay's `member` frame is taken this way; one the host
    /// missed leaves the member waiting for Admit.
    fn link_admits(&self, role: RoomRole, invite: Option<&str>) -> bool {
        let now = crate::chat::now_ms();
        self.room
            .links
            .iter()
            .any(|l| Some(l.id.as_str()) == invite && l.role == role && l.live(now))
    }

    /// The host's reusable link for `role`, made on the relay (kept until revoked) if there is
    /// no live one yet; and whether it was made now.
    pub fn link(&mut self, role: RoomRole, links: &dyn Links) -> Result<(LinkView, bool), String> {
        self.link_lasting(role, None, links, crate::chat::now_ms())
    }

    /// `link`, one made now working for `lasts` (None: until revoked). A live link already there
    /// is handed out as it is; one that ran out by `now` never is.
    pub fn link_lasting(
        &mut self,
        role: RoomRole,
        lasts: Option<u64>,
        links: &dyn Links,
        now: u64,
    ) -> Result<(LinkView, bool), String> {
        self.link_by(role, lasts, links, Maker::Host, None, now)
    }

    /// The host's link for `role` that still lets people in at `now`.
    fn live_link(&self, role: RoomRole, now: u64) -> Option<&SecretLink> {
        self.room
            .links
            .iter()
            .find(|l| l.role == role && l.live(now))
    }

    /// `link_lasting`, made by `by`, a guest then in `by_role`.
    fn link_by(
        &mut self,
        role: RoomRole,
        lasts: Option<u64>,
        links: &dyn Links,
        by: Maker,
        by_role: Option<RoomRole>,
        now: u64,
    ) -> Result<(LinkView, bool), String> {
        if let Some(l) = self.live_link(role, now) {
            return Ok((self.link_view(l, None), false));
        }
        let lasts = link_lasts(lasts)?;
        let (id, secret, created, expires) = links.create_link(role, lasts)?;
        let l = SecretLink {
            id: id.clone(),
            role,
            secret,
            created,
            expires,
            lasts,
            by: Some(by),
            by_role,
        };
        self.room.invites.push(id);
        self.room.links.push(l.clone());
        self.persist();
        Ok((self.link_view(&l, Some(0)), true))
    }

    /// Who in the old room of a moved project still has to be sent on, and as what: each person
    /// the old relay lists as let in (members from before the move, and anyone let in since
    /// through one of its old links) whom the new relay doesn't list as let in yet, and whom the
    /// host hasn't removed, nor sent on within `MOVED_RESEND_MS` of `now`. Once the project's key has
    /// changed since the move, only those this Mac already lists: anyone else needs a new link, as in
    /// a project that never moved.
    pub fn to_forward(&self, old: &[Member], new: &[Member], now: u64) -> Vec<(String, RoomRole)> {
        let Some(from) = &self.room.moved_from else {
            return Vec::new();
        };
        let changed = self.room.newest_epoch() != from.epoch;
        old.iter()
            .filter(|m| m.admitted && !m.returning && m.id != from.host)
            .filter(|m| !self.room.revoked.iter().any(|r| r == &m.id))
            .filter(|m| !new.iter().any(|n| n.id == m.id && n.admitted))
            .filter(|m| !changed || self.room.members.iter().any(|k| k.id == m.id))
            .filter(|m| {
                from.told
                    .get(&m.id)
                    .is_none_or(|&t| now.saturating_sub(t) >= MOVED_RESEND_MS)
            })
            .map(|m| (m.id.clone(), m.role))
            .collect()
    }

    /// The notices that send `people` on to this room: each a `dm` frame on the old room, sealed
    /// there, routed to that person alone and holding only their own role's reusable link, made
    /// here when there is none yet. A link that can't be made fails the whole pass, so every
    /// notice made is for everyone in `people`: the caller sends them all, then notes them told
    /// (`told`). They are under the key the project moved with, the newest one people in the old room
    /// know: this room's key changes aren't announced there. None while this room is frozen.
    pub fn moved_notices(
        &mut self,
        people: &[(String, RoomRole)],
        links: &dyn Links,
    ) -> Result<Vec<Frame>, String> {
        let Some(from) = self.room.moved_from.clone().filter(|_| !self.frozen()) else {
            return Ok(Vec::new());
        };
        let key = (self.room.key_of(from.epoch)).ok_or("the key it moved with isn't here")?;
        let mut out = Vec::new();
        let now = crate::chat::now_ms();
        for (id, role) in people {
            self.link_lasting(*role, None, links, now)?;
            let l = self
                .live_link(*role, now)
                .ok_or("the new server's link wasn't kept")?;
            let notice = crate::dm::Sealed::Moved {
                from: from.host.clone(),
                to: id.clone(),
                relay: self.room.relay.clone(),
                room: self.room.room.clone(),
                secret: l.secret.clone(),
            };
            out.push(crate::dm::seal(&key, Sender::Host, &from.room, &notice));
        }
        Ok(out)
    }

    /// The relay has the notices for `people`, sent at `now` with links from `links`: they aren't
    /// sent again for `MOVED_RESEND_MS`. Not for those whose link was replaced or ended meanwhile.
    pub fn told(&mut self, people: &[(String, RoomRole)], links: &[SecretLink], now: u64) {
        let live = |role| self.live_link(role, now);
        let stands = |role| live(role).is_some_and(|l| links.iter().any(|k| k.id == l.id));
        let told: Vec<_> = people.iter().filter(|(_, r)| stands(*r)).collect();
        let Some(f) = &mut self.room.moved_from else {
            return;
        };
        for (id, _) in told {
            f.told.insert(id.clone(), now);
        }
        self.persist();
    }

    /// The host's reusable links, with how many joined through each.
    pub fn links(&mut self, links: &dyn Links) -> Result<Vec<LinkView>, String> {
        Ok(self.sharing(links, crate::chat::now_ms())?.links)
    }

    /// The secret links and the invite history from one read of the relay's invites, so the
    /// two never disagree. A link the relay no longer holds (revoked elsewhere, or the room is
    /// gone) moves to the history as revoked; a maker is kept only while the relay lists the
    /// invite.
    pub fn sharing(&mut self, links: &dyn Links, now: u64) -> Result<SharingView, String> {
        let list = links.invites()?;
        let held = |id: &str| list.invites.iter().any(|i| i.id == id);
        let (kept, gone): (Vec<_>, Vec<_>) = std::mem::take(&mut self.room.links)
            .into_iter()
            .partition(|l| held(&l.id));
        self.room.links = kept;
        self.room
            .invites
            .retain(|id| !gone.iter().any(|l| &l.id == id));
        let kept = |r: &Room| r.invited_by.len() + r.join_invites.len() + r.emailed_invites.len();
        let makers = kept(&self.room);
        self.room.invited_by.retain(|id, _| held(id));
        self.room.join_invites.retain(|id, _| held(id));
        self.room.emailed_invites.retain(|id, _| held(id));
        if !gone.is_empty() || kept(&self.room) != makers {
            for l in &gone {
                self.keep_revoked(l, None, None);
            }
            self.persist();
        }
        let joined = |id: &str| list.invites.iter().find(|i| i.id == id).map(|i| i.joined);
        // A link that ran out shows in the history only, where it can be renewed.
        Ok(SharingView {
            links: self
                .room
                .links
                .iter()
                .filter(|l| l.live(now))
                .map(|l| self.link_view(l, joined(&l.id)))
                .collect(),
            history: self.history_of(&list, now),
        })
    }

    /// Make the secret link `id` work for `lasts` from `now` (None: until revoked), whether or
    /// not it had run out. The link as it was before, for the log's undo, and its new expiry as
    /// the relay set it. Refused for a link this
    /// room doesn't hold, and for renewing a run-out link whose role has a live one since: a role
    /// has one live link.
    pub fn set_link_lasts(
        &mut self,
        id: &str,
        lasts: Option<u64>,
        links: &dyn Links,
        now: u64,
    ) -> Result<(SecretLink, Option<u64>), String> {
        let lasts = link_lasts(lasts)?;
        let Some(was) = self.room.links.iter().find(|l| l.id == id).cloned() else {
            return Err("That link was revoked, so it can't be changed.".into());
        };
        if !was.live(now) && self.live_link(was.role, now).is_some() {
            return Err("This role has a newer link. Change that one instead.".into());
        }
        let expires = links.set_lasts(id, lasts)?;
        if let Some(l) = self.room.links.iter_mut().find(|l| l.id == id) {
            l.expires = expires;
            l.lasts = lasts;
        }
        self.persist();
        Ok((was, expires))
    }

    /// Revoke a reusable link: no one else joins through it. The people it let in stay until
    /// the host removes them. The link revoked, or None when it was already gone here.
    pub fn revoke_link(
        &mut self,
        id: &str,
        members: &dyn Members,
    ) -> Result<Option<SecretLink>, String> {
        self.revoke_link_by(id, members, Maker::Host)
    }

    /// Whether a Team lead made the secret link `id` and its maker isn't an Owner now.
    fn lead_made(&self, id: &str) -> bool {
        self.room.links.iter().any(|l| {
            l.id == id
                && l.by_role == Some(RoomRole::Lead)
                && matches!(&l.by, Some(Maker::Owner(m))
                    if !self.member(m).is_some_and(|x| x.role == RoomRole::Owner))
        })
    }

    /// `revoke_link`, done by `by`.
    fn revoke_link_by(
        &mut self,
        id: &str,
        members: &dyn Members,
        by: Maker,
    ) -> Result<Option<SecretLink>, String> {
        let Some(l) = self.room.links.iter().find(|l| l.id == id).cloned() else {
            return Ok(None);
        };
        let already = members.drop_invite(id)?;
        self.room.links.retain(|x| x.id != id);
        self.room.invites.retain(|x| x != id);
        // Already gone (revoked elsewhere, an earlier try whose answer was lost, or the whole room
        // gone): whoever revoked it, and when, isn't this ask.
        let (at, by) = if already {
            (None, None)
        } else {
            (Some(crate::chat::now_ms()), Some(by))
        };
        self.keep_revoked(&l, at, by);
        self.persist();
        Ok(Some(l))
    }

    /// Withdraw a single-use invite, so its link lets nobody in. Whether someone had already used
    /// it (their ask for the room key uses up its token), or None when this room has no invite by
    /// that id, as after it was withdrawn.
    pub fn withdraw(&mut self, id: &str, members: &dyn Members) -> Result<Option<bool>, String> {
        if !self.room.invites.iter().any(|x| x == id) {
            return Ok(None);
        }
        members.drop_invite(id)?;
        self.room.invites.retain(|x| x != id);
        self.room.join_invites.remove(id);
        self.room.emailed_invites.remove(id);
        let used = self.room.key_tokens.remove(id).is_none();
        self.persist();
        Ok(Some(used))
    }

    /// Close every invite the relay lists: each secret link revoked, each unused single-use invite
    /// withdrawn, and one this room has no record of dropped on the relay, so no link it lists
    /// lets anyone in. One that ran out by this Mac's clock goes too, since the relay's clock
    /// decides and may be behind. Used invites stay in the history. The ones closed, and the first
    /// error, after trying the rest.
    pub fn revoke_all_links(
        &mut self,
        links: &dyn Links,
        members: &dyn Members,
        now: u64,
    ) -> Result<(Vec<InviteView>, Option<String>), String> {
        let open = self.sharing(links, now)?.history;
        let mut closed = Vec::new();
        let mut failed = None;
        for v in open
            .into_iter()
            .filter(|v| matches!(v.status, InviteStatus::Active | InviteStatus::Expired))
        {
            let done = match self.revoke_link(&v.id, members) {
                Ok(Some(_)) => Ok(()),
                Ok(None) => match self.withdraw(&v.id, members) {
                    Ok(Some(_)) => Ok(()),
                    Ok(None) => members.drop_invite(&v.id).map(drop),
                    Err(e) => Err(e),
                },
                Err(e) => Err(e),
            };
            match done {
                Ok(()) => closed.push(v),
                Err(e) => {
                    failed.get_or_insert(e);
                }
            }
        }
        Ok((closed, failed))
    }

    /// Remember a revoked link for the invite history, keeping at most `REVOKED_KEPT`.
    fn keep_revoked(&mut self, l: &SecretLink, at: Option<u64>, by: Option<Maker>) {
        // The first record stands: a later one can only know less.
        if self.room.revoked_links.iter().any(|r| r.id == l.id) {
            return;
        }
        self.room.revoked_links.push(RevokedLink {
            id: l.id.clone(),
            role: l.role,
            created: l.created,
            by: l.by.clone(),
            revoked: at,
            revoked_by: by,
        });
        let over = self.room.revoked_links.len().saturating_sub(REVOKED_KEPT);
        self.room.revoked_links.drain(..over);
    }

    /// The invite history, newest first: what the relay still lists (secret links, and single-use
    /// invites until they are withdrawn or 30 days past expiry), with who joined through each,
    /// and the secret links revoked here. A withdrawn single-use invite drops out.
    fn history_of(&self, list: &InviteList, now: u64) -> Vec<InviteView> {
        let people = |invite: &str| -> Vec<String> {
            list.people
                .iter()
                .filter(|j| j.invite == invite)
                .map(|j| j.id.clone())
                .collect()
        };
        let made_by = |id: &str| {
            self.room
                .links
                .iter()
                .find(|l| l.id == id)
                .and_then(|l| l.by.as_ref())
                .or_else(|| self.room.invited_by.get(id))
                .cloned()
        };
        let mut all: Vec<InviteView> = list
            .invites
            .iter()
            .map(|i| InviteView {
                id: i.id.clone(),
                role: i.role,
                reusable: i.reusable,
                // A relay from before it kept the time says 0.
                created: i.created.filter(|&c| c > 0),
                expires: i.expires,
                status: if i.reusable && i.expires.is_some_and(|e| e <= now) {
                    InviteStatus::Expired
                } else if i.reusable {
                    InviteStatus::Active
                } else if i.used {
                    InviteStatus::Used
                } else if i.expires.is_some_and(|e| e <= now) {
                    InviteStatus::Expired
                } else {
                    InviteStatus::Active
                },
                revoked: None,
                by: made_by(&i.id),
                revoked_by: None,
                people: people(&i.id),
            })
            .collect();
        all.extend(
            self.room
                .revoked_links
                .iter()
                .filter(|r| !list.invites.iter().any(|i| i.id == r.id))
                .map(|r| InviteView {
                    id: r.id.clone(),
                    role: r.role,
                    reusable: true,
                    created: Some(r.created),
                    expires: None,
                    status: InviteStatus::Revoked,
                    revoked: r.revoked,
                    by: r.by.clone(),
                    revoked_by: r.revoked_by.clone(),
                    people: people(&r.id),
                }),
        );
        all.sort_by_key(|v| std::cmp::Reverse(v.created.unwrap_or(0)));
        all
    }

    fn link_view(&self, l: &SecretLink, joined: Option<u32>) -> LinkView {
        LinkView {
            id: l.id.clone(),
            role: l.role,
            url: invite_link_role(secret_link(&self.room, &l.secret), l.role),
            created: l.created,
            joined,
            expires: l.expires,
        }
    }

    /// How a member the relay reports came in, which it says only while they have no name.
    fn came_in(&mut self, id: &str, came: Option<Came>) {
        if self.room.revoked.iter().any(|r| r == id) {
            return;
        }
        match came {
            Some(c) => drop(self.room.came.insert(id.into(), c)),
            None => drop(self.room.came.remove(id)),
        }
    }

    /// A member the relay reports, unadmitted until the host admits them. Reported again, they
    /// keep their place under the name, photo and role the relay now gives.
    fn joined(&mut self, id: &str, name: &str, photo: Option<String>, role: RoomRole) {
        if self.room.revoked.iter().any(|r| r == id) {
            return;
        }
        let name = crate::chat::display_name(name);
        let mut old = None;
        match self.room.members.iter_mut().find(|x| x.id == id) {
            Some(x) => {
                old = Some((std::mem::replace(&mut x.name, name.clone()), x.admitted));
                x.photo = photo;
                // More power than the host admitted them with: a link meant for someone
                // else, perhaps. They wait for Admit again.
                if role.rank() > x.role.rank() {
                    x.admitted = false;
                }
                x.role = role;
            }
            None => {
                self.changes += 1;
                self.dropped_waiting.retain(|m| m.id != id);
                // Who a channel is for may have changed while they were out.
                self.owe_nothing(id);
                self.room.members.push(Member {
                    id: id.into(),
                    name: name.clone(),
                    photo,
                    admitted: false,
                    role,
                    returning: false,
                    asked_again: false,
                    addressed: None,
                    joined: None,
                })
            }
        }
        // Someone the relay now gives another role than Owner brings no agents of their own.
        self.drop_unowned_agents();
        if let Some((old, admitted)) = old.filter(|(old, _)| !old.eq_ignore_ascii_case(&name)) {
            if admitted && !old.is_empty() {
                let names = self.room.member_names.entry(id.into()).or_default();
                if !names.iter().any(|n| n.eq_ignore_ascii_case(&old)) {
                    names.push(old.clone());
                }
            }
            self.keep_accountable(id, &old, &name);
        }
    }

    /// The member `id` was called `old` and is called `new` now: what the host chose them
    /// Accountable for is kept under the new name.
    fn keep_accountable(&self, id: &str, old: &str, new: &str) {
        let dir = &self.store_dir;
        let kept = crate::store::Store::new(dir.clone())
            .load_config()
            .map_err(crate::bridge::BridgeError::from)
            .and_then(|c| {
                let host = crate::chat::display_name(&c.user_name);
                let rest = self.room.members.iter().filter(|m| m.id != id);
                let others = crate::accountable::people(&host, &rest.cloned().collect::<Vec<_>>());
                crate::accountable::renamed(dir, &self.room.project, id, old, new, &others)
            });
        if let Err(e) = kept {
            eprintln!("yoke: keeping a renamed member Accountable: {e}");
        }
    }

    /// Ticket a message as its member; the `Sent` ack, or why it failed. A Send to agents
    /// goes to the window to snapshot instead, and is acked when it answers.
    fn deliver(
        &mut self,
        m: &Member,
        h: &Held,
        sous: &dyn Sous,
        operations: bool,
        spent: Option<&Spent>,
        approval: Option<&Approval>,
    ) -> Result<Option<Frame>, Undelivered> {
        self.deliver_with(m, h, sous, spent, |author, message| match &h.cook {
            Some(cook) => sous.send_to(cook, &h.text, h.context.as_deref(), author, message),
            // Nobody approved it for an agent.
            None if matches!(approval, Some(Approval::Rule { rule, .. }) if rule == FOR_PEOPLE) => {
                sous.send_to_people(&h.text, h.context.as_deref(), author, message)
            }
            None if operations => sous.send_operations(&h.text, author, message),
            None => sous.send(&h.text, h.context.as_deref(), author, message),
        })
    }

    /// Put a member's message in the chat for the people it names, and give it to no agent.
    fn deliver_to_people(
        &mut self,
        m: &Member,
        h: &Held,
        sous: &dyn Sous,
    ) -> Result<Option<Frame>, Undelivered> {
        self.deliver_with(m, h, sous, None, |author, message| {
            sous.post_to_people(&h.text, h.context.as_deref(), author, message)
        })
    }

    /// `send` a member's message under the id kept for it, once its checks pass again.
    fn deliver_with(
        &mut self,
        m: &Member,
        h: &Held,
        sous: &dyn Sous,
        spent: Option<&Spent>,
        send: impl FnOnce(&Author, Option<String>) -> Result<Event, Undelivered>,
    ) -> Result<Option<Frame>, Undelivered> {
        // Yoke quit after the thread had it and before its sender was told.
        if let Some(ack) = self.went_as(h, sous) {
            return Ok(Some(self.finish(&m.id, &h.id, ack)));
        }
        // Held before the host made them a Viewer.
        if m.role == RoomRole::Viewer {
            return Err(Undelivered::NotSent(VIEWER_ONLY.into()));
        }
        // Asked of the window, or approved, just before the project moved.
        if moved(&h.id, sous) {
            return Err(Undelivered::NotSent(CHAT_MOVED.into()));
        }
        if h.canvas.is_some() {
            // Held since before the project's agents went.
            if sous.without_agents() {
                return Err(Undelivered::NotSent(NO_AGENTS_HERE.into()));
            }
            if !self
                .room
                .asking
                .iter()
                .any(|a| a.member == h.member && a.id == h.id)
            {
                self.room.asking.push(Held {
                    spent: spent.cloned(),
                    ..h.clone()
                });
            }
            if let Some(n) = &self.on_canvas {
                n();
            }
            return Ok(None);
        }
        // Checked again: the host may have changed the channel while it was held.
        if let Some(no) = self.channel_refusal(&m.id, h) {
            return Err(Undelivered::NotSent(no.words().into()));
        }
        let message =
            (self.place(h).map_err(Undelivered::NotSent)?).unwrap_or_else(crate::store::new_id);
        self.note_going(h, &message, spent);
        let message = Some(message);
        let author = Author::guest(&m.id, &m.name);
        let sent = send(&author, message);
        self.forget_going(&h.member, &h.id);
        match sent? {
            Event::Sent { id, .. } => {
                Ok(Some(self.finish(&m.id, &h.id, Ack::Sent { message: id })))
            }
            _ => Err(Undelivered::Unsure("unexpected thread event".into())),
        }
    }

    /// Keep, before `h` goes to the agents, the id it goes under.
    fn note_going(&mut self, h: &Held, message: &str, spent: Option<&Spent>) {
        self.forget_going(&h.member, &h.id);
        self.room.going.push(Going {
            member: h.member.clone(),
            id: h.id.clone(),
            message: message.into(),
            spent: spent.cloned(),
            answered: false,
        });
        self.persist();
    }

    fn forget_going(&mut self, member: &str, id: &str) {
        (self.room.going).retain(|g| !(g.member == member && g.id == id));
    }

    /// What to answer `h` when Yoke quit while it was being sent and it is in the thread already.
    fn went_as(&mut self, h: &Held, sous: &dyn Sous) -> Option<Ack> {
        let theirs = |g: &&Going| g.member == h.member && g.id == h.id;
        let message = self.room.going.iter().find(theirs)?.message.clone();
        self.settle_days(sous);
        let unsettled = (self.room.going.iter()).any(|g| theirs(&g) && g.spent.is_some());
        let fate = sous.fate(&message);
        if fate.is_some() && unsettled {
            for g in &mut self.room.going {
                g.answered |= g.message == message;
            }
        } else {
            self.forget_going(&h.member, &h.id);
        }
        Some(match fate? {
            Fate::Sent => Ack::Sent { message },
            Fate::NotSent => Ack::Refused {
                error: NOT_SENT_SINCE.into(),
            },
        })
    }

    /// Settle what the requests Yoke quit while sending counted against their agents' days: given
    /// back for one that never went, whoever its sender is now, and counted for good for one that
    /// did or may have.
    fn settle_days(&mut self, sous: &dyn Sous) {
        // Another room holds the record of one closed or moved, and settles it.
        if self.closed {
            return;
        }
        let (before, mut back, mut settled) = (self.room.going.clone(), Vec::new(), false);
        for g in self.room.going.iter_mut().filter(|g| g.spent.is_some()) {
            let Some(went) = sous.sent_yet(&g.message) else {
                continue;
            };
            settled = true;
            let spent = g.spent.take();
            back.extend(spent.filter(|_| !went));
        }
        if !settled {
            return;
        }
        (self.room.going).retain(|g| !g.answered || g.spent.is_some());
        // Saved first: quitting between the two leaves it counted, never given back twice.
        if let Err(e) = self.save() {
            eprintln!("yoke: saving room for {}: {e}", self.room.project);
            self.room.going = before;
            return;
        }
        for spent in back {
            self.refund(Some(spent));
        }
    }

    fn finish(&mut self, member: &str, id: &str, ack: Ack) -> Frame {
        self.room.done.push(Done {
            member: member.into(),
            id: id.into(),
            ack: ack.clone(),
        });
        if self.room.done.len() > DONE_MAX {
            self.room.done.drain(..self.room.done.len() - DONE_MAX);
        }
        self.ack(id, &ack)
    }

    /// Admit a member (D13); their waiting messages go on, or to Hold. The
    /// frames to send, and why a message couldn't go (that is final; see `release`).
    pub fn admit(
        &mut self,
        member: &str,
        sous: &dyn Sous,
        members: &dyn Members,
    ) -> (Vec<Frame>, Result<(), String>) {
        if let Err(e) = members.admit(member) {
            return (Vec::new(), Err(e));
        }
        // The host's own Admit ends a removal, here as on the relay; a list read before it can't
        // make them a returnee again, and the removal is never sent again.
        self.room.returned.retain(|r| r != member);
        self.room.revoked.retain(|r| r != member);
        self.room.recorded.retain(|r| r != member);
        self.changes += 1;
        if self.member(member).is_none() {
            if let Err(e) = self.refresh(members) {
                return (Vec::new(), Err(e));
            }
        }
        if self.member(member).is_none() {
            return (Vec::new(), Err("not a member of this project".into()));
        }
        let (frames, result) = self.admitted_now(member, sous);
        // A guest who joined by a key-less link gets the room key first, to open the rest.
        let key = self.key_for(member);
        (key.into_iter().chain(frames).collect(), result)
    }

    /// The invite `id` was used up by `member`'s ask for the room key. When the host made it by
    /// pressing Admit on that same person's request to join, they are admitted now; the invite
    /// is no one's to admit by after that. A returnee still waits for the host's own Admit.
    fn admit_requester(
        &mut self,
        member: &str,
        id: &str,
        mut frames: Vec<Frame>,
        sous: &dyn Sous,
        members: &dyn Members,
    ) -> Vec<Frame> {
        let Some(asker) = self.room.join_invites.remove(id) else {
            return frames;
        };
        self.persist();
        if asker != member || self.room.returned.iter().any(|r| r == member) {
            eprintln!("yoke: an invite made for a request to join was used by someone else");
            return frames;
        }
        let (more, done) = self.admit(member, sous, members);
        self.log_admitted(member, id, &done);
        frames.extend(more);
        frames
    }

    /// The invite `id` for `role`, about to be emailed, lets in whoever owns the address it goes to.
    /// Kept before it is sent, so their ask can't come first.
    pub fn lets_addressee_in(&mut self, id: &str, role: RoomRole) {
        self.room.emailed_invites.insert(id.into(), role);
        self.persist();
    }

    /// The invite `id`, which the host had emailed to let its address's owner in, was used up by
    /// `member`'s ask for the room key. They are admitted now when the relay's member list, read
    /// now, says they joined by this invite, at the `role` it was made for, and that Clerk verified
    /// its address as theirs. Anyone
    /// else waits for the host's Admit, as does a returnee, and everyone when it can't be read.
    fn admit_addressee(
        &mut self,
        member: &str,
        id: &str,
        role: RoomRole,
        mut frames: Vec<Frame>,
        sous: &dyn Sous,
        members: &dyn Members,
    ) -> Vec<Frame> {
        self.persist();
        let list = match members.list() {
            Ok(list) => list,
            Err(e) => {
                eprintln!("yoke: checking who used an emailed invite: {e}");
                return frames;
            }
        };
        let theirs = (list.iter())
            .any(|m| m.id == member && m.role == role && m.addressed.as_deref() == Some(id));
        // Marks whoever the relay says the host removed before as returned.
        self.merge(list);
        if !theirs || self.room.returned.iter().any(|r| r == member) {
            return frames;
        }
        let (more, done) = self.admit(member, sous, members);
        self.log_admitted(member, id, &done);
        frames.extend(more);
        frames
    }

    /// Log that `member` was let in, or why not, as they used the invite `id`.
    fn log_admitted(&self, member: &str, id: &str, done: &Result<(), String>) {
        let error = done.as_ref().err().map(String::as_str);
        if let Some(e) = error {
            eprintln!("yoke: admitting {member:?} by their invite: {e}");
        }
        if let Some(dir) = self.rooms_parent() {
            crate::rooms::log_request(
                dir,
                &self.room.project,
                &crate::rooms::RequestLine {
                    action: "admitted",
                    member,
                    invite: Some(id),
                    undo: "Remove them",
                    error,
                },
            );
        }
    }

    /// The requests to join, as last read.
    pub fn requests(&self) -> &[JoinRequest] {
        &self.requests
    }

    /// How many answers to requests to join so far, for `set_requests`.
    pub fn answers(&self) -> u64 {
        self.answers
    }

    /// Take in a read of the requests to join started when `answers` said `before`; true when it
    /// changed what the host sees. One that an answer since may have overtaken is dropped.
    /// Someone the host removed and hasn't let back in is marked so whichever room their request
    /// came to: the room kept for the project's links has no members, so its relay can't say.
    pub fn set_requests(&mut self, mut list: Vec<JoinRequest>, before: u64) -> bool {
        for r in &mut list {
            r.returning |=
                self.room.revoked.contains(&r.member) || self.room.returned.contains(&r.member);
        }
        if before != self.answers || self.requests == list {
            return false;
        }
        self.requests = list;
        true
    }

    /// Admit on `member`'s request to join: `make` a single-use invite, as Viewer, that admits
    /// them with no second press once their own ask for the room key proves it, and mark the
    /// request invited on the relay. The invite is withdrawn when that mark fails. Its link,
    /// naming the project `name`, and the address to send it to.
    pub fn invite_requester(
        &mut self,
        member: &str,
        name: &str,
        members: &dyn Members,
        make: impl FnOnce() -> Result<(String, String, bool), String>,
    ) -> Result<RequesterInvite, String> {
        let request = self
            .requests
            .iter()
            .find(|r| r.member == member)
            .ok_or(NO_REQUEST)?;
        if request.status == JoinStatus::Invited || self.requester_invite(member).is_some() {
            return Err("They're invited already.".into());
        }
        let email = request.email.clone();
        if !crate::links::is_email(&email) {
            return Err("That request to join has no usable email address.".into());
        }
        let (id, secret, emails) = make()?;
        let link = invite_link_named(
            invite_link_role(self.keyless_invite(&id, &secret), RoomRole::Viewer),
            name,
        );
        self.room.join_invites.insert(id.clone(), member.into());
        self.persist();
        if let Err(e) = members.set_join_request(member, JoinStatus::Invited) {
            if let Err(w) = self.withdraw(&id, members) {
                eprintln!("yoke: couldn't withdraw an invite for a request to join: {w}");
            }
            return Err(e);
        }
        self.mark_request(member, JoinStatus::Invited);
        Ok(RequesterInvite {
            id,
            link,
            email,
            emails,
        })
    }

    /// Undo Admit on `member`'s request to join: withdraw its invite and open the request again.
    /// Refused once they are in the project: Remove takes them out then.
    pub fn uninvite_requester(
        &mut self,
        member: &str,
        members: &dyn Members,
    ) -> Result<(), String> {
        if self.member(member).is_some() {
            return Err(REQUESTER_JOINED.into());
        }
        if let Some(id) = self.requester_invite(member) {
            self.withdraw(&id, members)?;
        }
        self.answer_request(member, JoinStatus::Open, members)
    }

    /// Set where `member`'s request to join stands, on the relay and here. Dismissing one withdraws
    /// the invite an Admit made for it, so it can't let them in after all.
    pub fn answer_request(
        &mut self,
        member: &str,
        status: JoinStatus,
        members: &dyn Members,
    ) -> Result<(), String> {
        if status == JoinStatus::Dismissed {
            if let Some(id) = self.requester_invite(member) {
                self.withdraw(&id, members)?;
            }
        }
        members.set_join_request(member, status)?;
        self.mark_request(member, status);
        Ok(())
    }

    fn mark_request(&mut self, member: &str, status: JoinStatus) {
        self.answers += 1;
        if let Some(r) = self.requests.iter_mut().find(|r| r.member == member) {
            r.status = status;
        }
    }

    /// The invite made by Admit on `member`'s request that hasn't been used yet, if any.
    pub fn requester_invite(&self, member: &str) -> Option<String> {
        self.room
            .join_invites
            .iter()
            .find(|(_, m)| *m == member)
            .map(|(id, _)| id.clone())
    }

    /// Whether the host has answered `member`'s request again since Admit made invite `id` for it.
    /// Not once they are in the project, nor when someone else used that invite up, which leaves the
    /// request marked invited.
    pub fn answered_since(&self, member: &str, id: &str) -> bool {
        match self.requester_invite(member) {
            _ if self.member(member).is_some() => false,
            Some(now) => now != id,
            None => !(self.requests.iter())
                .any(|r| r.member == member && r.status == JoinStatus::Invited),
        }
    }

    /// Mark a member admitted; their waiting messages go on, or wait for the host's approval.
    fn admitted_now(&mut self, member: &str, sous: &dyn Sous) -> (Vec<Frame>, Result<(), String>) {
        let Some(m) = self.room.members.iter_mut().find(|m| m.id == member) else {
            return (Vec::new(), Err("not a member of this project".into()));
        };
        m.admitted = true;
        m.asked_again = false;
        self.note_listed(member);
        // A guest admitted after the last snapshot left the relay's backlog still gets one.
        self.forget_snapshots();
        self.persist();
        // Whatever no longer needs the host's Approve goes now, as it would at the next tick.
        let (mut frames, result) = self.release_ready(sous, Some(member));
        // What is still held waits for the host's Approve. A request that can't be entered now is
        // entered with the host's answer, which isn't carried out without it.
        for mut h in std::mem::take(&mut self.room.held) {
            if h.member == member {
                h.logged = h.logged || self.enter(&h, &Approval::Pending).is_ok();
                let error = h.capped.clone();
                frames.push(self.ack(&h.id, &Ack::Held { error }));
            }
            self.room.held.push(h);
        }
        self.persist();
        (frames, result)
    }

    /// Whether `h`, which waits for the host or for its agent's day, can go in the chat now for
    /// the people it names instead, with no agent given it.
    fn only_for_people(&self, h: &Held, sous: &dyn Sous) -> bool {
        h.hire.is_none()
            && h.offer.is_none()
            && h.canvas.is_none()
            && self.let_in(&h.member)
            && !self.unchecked_leaves.contains(&h.member)
            && sous.only_for_people(
                h.cook.as_deref(),
                &h.text,
                h.context.as_deref(),
                &Author::guest(&h.member, &self.name_of(&h.member)),
            )
    }
    /// `passes` for the message `h`. With no agents in the project one that asks for none goes to
    /// its people; a Send to agents is not one of those.
    fn passes_held(&self, h: &Held, sous: &dyn Sous) -> Option<Approval> {
        let for_people = for_people(h, sous);
        if for_people.is_some() && !self.room.auto_approve {
            return for_people;
        }
        self.passes(&h.member, h.cook.as_deref(), sous)
    }

    /// Why an admitted member's message to `cook` (when None, whoever `send` goes to: the Front
    /// desk agent, or the Concierge when there is none) goes to it without
    /// the host's Approve, or None when it waits: one that names no agent goes to the people in a
    /// project without agents (`deliver` then lets no agent have it), every message goes while the room lets them all
    /// through, and otherwise one to an agent at YOLO, its own or the host's, or whose owner let
    /// this member's requests through. The Concierge (`sous`) has no level of its own, so it
    /// goes by the host's.
    fn passes(&self, member: &str, cook: Option<&str>, sous: &dyn Sous) -> Option<Approval> {
        let host = sous.host_name();
        if self.room.auto_approve {
            return Some(Approval::Rule {
                by: host,
                rule: "everyone's requests in this project".into(),
            });
        }
        let cook = (cook.map(str::to_string))
            .or_else(|| sous.front_desk())
            .unwrap_or_else(|| "sous".into());
        let cook = cook.as_str();
        let defs = match crate::risk::load(&self.store_dir) {
            Ok(d) => d,
            Err(e) => {
                eprintln!("yoke: reading the Autonomy setting: {e}; asking the host");
                return None;
            }
        };
        use crate::agent_autonomy::{decide, let_through_by, Approved, Decision};
        let project = &self.room.project;
        let Decision::Go(why) = decide(&self.store_dir, &defs, project, cook, member) else {
            return None;
        };
        // Who turned it on, as its change log says; only the agent's owner can.
        let by = let_through_by(&self.store_dir, project, cook, member, &why)
            .unwrap_or_else(|| "the agent's owner".into());
        Some(match why {
            Approved::Yolo => Approval::Yolo { by },
            Approved::HostYolo => Approval::Yolo { by: host },
            Approved::Person { .. } => Approval::Rule {
                by,
                rule: format!("{}'s requests to {cook}", self.name_of(member)),
            },
        })
    }

    /// Count `h` against its agent's requests from other people today, as it goes; why it
    /// waits instead when that agent, on the host's own Claude or Codex sign-in, took the day's
    /// limit, or when the count can't be checked (`request_cap`). A Send to agents goes to the
    /// Concierge. With `once`, that message's id, asking again for the same agent and day counts
    /// nothing more.
    fn cap(&self, h: &Held, sous: &dyn Sous, once: Option<&str>) -> Result<Option<Spent>, String> {
        use crate::request_cap::{
            full_note, limit, on_subscription, take, take_for, unread_note, Take,
        };
        if h.cook.is_none() && sous.without_agents() {
            return Ok(None);
        }
        let cook = cap_cook(h, sous);
        let agent = cap_agent(&cook);
        let unread = |e: std::io::Error| {
            eprintln!("yoke: counting requests from other people to {cook}: {e}");
            unread_note(agent)
        };
        let role = self.role_of(&h.member);
        // No limit on them: nothing to count, so what runs the agent needn't be read.
        let limits = limit(&self.store_dir, &self.room.project).map_err(unread)?;
        if !limits.counts(role) {
            return Ok(None);
        }
        if !on_subscription(sous.backend_of(&cook).as_deref()) {
            return Ok(None);
        }
        let day = sous.today();
        let (dir, project) = (&self.store_dir, &self.room.project);
        let taken = match once {
            Some(id) => take_for(dir, project, &cook, role, &day, id),
            None => take(dir, project, &cook, role, &day),
        };
        match taken.map_err(unread)? {
            Take::Go => Ok(None),
            Take::Counted(role) => Ok(Some(Spent { cook, role, day })),
            Take::Full { limit, from } => Err(full_note(agent, &sous.host_name(), limit, from)),
        }
    }

    /// The role `member` has now, for the limit on their requests; the least for one not listed.
    fn role_of(&self, member: &str) -> RoomRole {
        self.member(member).map_or(RoomRole::Viewer, |m| m.role)
    }

    /// Give back a request `cap` counted that then didn't go: its entry or its place in a
    /// channel couldn't be written, or a canvas never got from the host's window to the agent. It
    /// stays held, is refused, or went with its sender.
    fn refund(&self, spent: Option<Spent>) {
        let Some(s) = spent else { return };
        let (dir, project) = (&self.store_dir, &self.room.project);
        if let Err(e) = crate::request_cap::give_back(dir, project, &s.cook, s.role, &s.day) {
            eprintln!(
                "yoke: a request to {} that didn't go stays counted: {e}",
                s.cook
            );
        }
    }

    /// Held already for its agent's day of requests from other people, and that agent still
    /// has none left today: nothing to try again until the day turns, the limit is raised or the
    /// project's agents go.
    fn still_capped(&self, h: &Held, sous: &dyn Sous) -> bool {
        h.capped.is_some() && for_people(h, sous).is_none() && {
            let cook = cap_cook(h, sous);
            let role = self.role_of(&h.member);
            let (dir, project) = (&self.store_dir, &self.room.project);
            crate::request_cap::full(dir, project, &cook, role, &sous.today())
        }
    }

    /// Why `h` waits now, when it was held for its agent's day and still is for another reason
    /// than it says: its sender's role or the limit changed since.
    fn new_reason(&self, h: &Held, sous: &dyn Sous) -> Option<String> {
        use crate::request_cap::{full_at, full_note, Take};
        let said = h.capped.as_deref()?;
        let cook = cap_cook(h, sous);
        let role = self.role_of(&h.member);
        let (dir, project) = (&self.store_dir, &self.room.project);
        let Take::Full { limit, from } = full_at(dir, project, &cook, role, &sous.today())? else {
            return None;
        };
        let why = full_note(cap_agent(&cook), &sous.host_name(), limit, from);
        (why != said).then_some(why)
    }

    /// A member's name as the host knows it, or their id.
    fn name_of(&self, member: &str) -> String {
        self.member(member)
            .map(|m| m.name.clone())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| member.into())
    }

    /// Enter what the gate does with `h` in the project's audit log: it waits (`Pending`), or
    /// `approval` settles it. The gate goes no further when this fails. An approval is the
    /// decision to let it through, entered before it goes: what went has an entry of its own. A
    /// host's answer to a request not entered yet enters the request before it.
    fn enter(&self, h: &Held, approval: &Approval) -> Result<(), ()> {
        let answered = matches!(
            approval,
            Approval::ApprovedBy { .. } | Approval::DeniedBy { .. }
        );
        let mut facts = Vec::new();
        if answered && !h.logged {
            facts.push(self.gate_fact(h, &Approval::Pending));
        }
        facts.push(self.gate_fact(h, approval));
        self.log_gate(&facts)
    }

    fn enter_facts(&self, facts: &[crate::audit::Fact]) -> io::Result<()> {
        let project = &self.room.project;
        crate::audit::record_in_room(&self.store_dir, project, facts, &self.room.members)
    }

    fn log_gate(&self, facts: &[crate::audit::Fact]) -> Result<(), ()> {
        self.enter_facts(facts).map_err(|e| {
            crate::applog::write(&format!(
                "audit log for {} not written, so the request was stopped: {e}",
                self.room.project
            ));
        })
    }

    fn gate_fact(&self, h: &Held, approval: &Approval) -> crate::audit::Fact {
        use crate::audit::{hash, Actor, Fact};
        let name = self.name_of(&h.member);
        // A new agent held for Approve is the agent the entry is about.
        let agent = match (&h.hire, &h.offer, h.cook.as_deref()) {
            (Some(x), _, _) => x.name.as_str(),
            (None, Some(x), _) => x.name.as_str(),
            (None, None, None | Some("sous")) => "Concierge",
            (None, None, Some(cook)) => cook,
        };
        let host = |name: &str| {
            Actor::person(&Author {
                name: name.into(),
                ..Author::default()
            })
        };
        // What the host approves: an agent working on a message, or a new agent being added.
        let (asked, to, doing) = match (&h.hire, &h.offer) {
            (Some(_), _) => (
                format!("to add {agent}"),
                format!("to add {agent}"),
                format!("adding {agent}"),
            ),
            (None, Some(_)) => (
                format!("to let their agent {agent} join"),
                format!("to let their agent {agent} join"),
                format!("their agent {agent} joining"),
            ),
            (None, None) => (
                agent.to_string(),
                format!("to {agent}"),
                format!("{agent} working on this"),
            ),
        };
        let (kind, action, actor) = match approval {
            Approval::NotRequired => (
                "approval",
                format!(
                    "{name} wrote only to people: no agent was asked, so it needed no approval"
                ),
                Actor::person(&Author::guest(&h.member, &name)),
            ),
            Approval::Pending => (
                "request",
                format!("{name} asked {asked}"),
                Actor::person(&Author::guest(&h.member, &name)),
            ),
            Approval::ApprovedBy { name: by } => (
                "approval",
                format!("{by} approved {doing} for {name}"),
                host(by),
            ),
            Approval::DeniedBy { name: by } => (
                "denial",
                format!("{by} denied {doing} for {name}"),
                host(by),
            ),
            Approval::WithdrawnBy { name: by } => (
                "withdrawal",
                format!("{by} withdrew {name}'s request {to}"),
                host(by),
            ),
            Approval::Yolo { .. } => (
                "approval",
                format!("Approved automatically: {agent} is on YOLO"),
                Actor::agent(agent),
            ),
            Approval::Rule { rule, .. } => (
                "approval",
                format!("Approved automatically: {rule}"),
                Actor::agent(agent),
            ),
        };
        let mut f = Fact::new(crate::chat::now_ms(), kind, action, actor);
        f.agent = (!matches!(approval, Approval::NotRequired)).then(|| agent.into());
        f.requester = Some(name.clone());
        f.approval = Some(approval.clone());
        f.link = Some(format!("message:{}", h.id));
        // As a message's own entry hashes it, so the two can be matched.
        let context = h.context.as_deref().unwrap_or("");
        f.input = Some(hash(&format!("{}:{context}{}", context.len(), h.text)));
        f
    }

    /// Ticket the held messages of admitted members that `pick` gives an approval, entered in the
    /// project's audit log first: one that can't be entered isn't sent and stays held. One
    /// that fails is final, as on the direct path (the ticket may have gone out):
    /// the guest is told, and the first failure is returned for the host.
    fn release(
        &mut self,
        pick: impl Fn(&Held) -> Option<Approval>,
        sous: &dyn Sous,
    ) -> (Vec<Frame>, Result<(), String>) {
        // Settled before the day is counted, so a request Yoke quit while sending counts once.
        let (mut frames, mut result) = (self.settle_going(sous), Ok(()));
        for h in self.room.held.clone() {
            let Some(m) = self.member(&h.member).filter(|m| m.admitted).cloned() else {
                continue;
            };
            let Some(approval) = pick(&h) else {
                continue;
            };
            // Whatever let it through to an agent, one that comes back meanwhile mustn't get it.
            let for_people = (h.capped.as_ref()).and_then(|_| for_people(&h, sous));
            let approval = for_people.unwrap_or(approval);
            // One new agent at a time: the next is kept as approved until it can start.
            if h.hire.is_some() {
                let (sent, done) = self.approve_hire(&m, &h, approval, sous);
                frames.extend(sent);
                if result.is_ok() {
                    result = done;
                }
                continue;
            }
            // The move can finish after the caller's own `refuse_moved`. One that can't be closed
            // in the log is not entered as approved either.
            let stuck = m.role != RoomRole::Viewer && held_moved(&h, sous);
            if stuck {
                frames.extend(self.refuse_moved(sous));
            }
            // Refused just now, or with one before it.
            if !(self.room.held.iter()).any(|x| x.member == h.member && x.id == h.id) {
                if result.is_ok() {
                    result = Err(HELD_MOVED.into());
                }
                continue;
            }
            if stuck {
                if result.is_ok() {
                    result = Err(APPROVAL_NOT_LOGGED.into());
                }
                continue;
            }
            // `release_ready` gives this only to one that no agent is given.
            let people = matches!(approval, Approval::NotRequired);
            // Nor is an Owner's own agent joining a request to an agent: the day's limit counts
            // neither.
            let spent = match h.offer.is_some() || people {
                true => None,
                false => match self.cap(&h, sous, None) {
                    Ok(spent) => {
                        // Not full any more: whatever happens next, that reason is gone.
                        if h.capped.is_some() {
                            self.set_capped(&h, None);
                        }
                        spent
                    }
                    Err(why) => {
                        if result.is_ok() {
                            result = Err(why.clone());
                        }
                        // Its sender hears why once, not at each tick that finds it still full.
                        if h.capped.as_deref() != Some(why.as_str()) {
                            let error = Some(why.clone());
                            frames.push(self.ack(&h.id, &Ack::Held { error }));
                            self.set_capped(&h, Some(why));
                        }
                        if matches!(approval, Approval::ApprovedBy { .. }) {
                            self.set_approved(&h, approval);
                        }
                        continue;
                    }
                },
            };
            if self.enter(&h, &approval).is_err() {
                self.refund(spent);
                if result.is_ok() {
                    result = Err(APPROVAL_NOT_LOGGED.into());
                }
                continue;
            }
            let kept = |x: &Held| !(x.member == h.member && x.id == h.id);
            if let Some(x) = &h.offer {
                self.room.held.retain(kept);
                frames.extend(self.release_offer(&m, &h, x));
                continue;
            }
            // Held until it has gone, since the room is saved on the way: a restart then finds it.
            let delivered = match people {
                true => self.deliver_to_people(&m, &h, sous),
                false => self.deliver(&m, &h, sous, false, spent.as_ref(), Some(&approval)),
            };
            self.room.held.retain(kept);
            match delivered {
                Ok(f) => frames.extend(f),
                Err(e) => {
                    if result.is_ok() {
                        result = Err(match &e {
                            // The move can finish between the check above and this.
                            Undelivered::NotSent(why) if why == CHAT_MOVED => HELD_MOVED.into(),
                            Undelivered::NotSent(why) if h.id.starts_with(PAGE_REPLY_ID) => format!(
                                "{}'s message wasn't sent ({}). The page they wrote it on can't tell them",
                                m.name,
                                why.trim_end_matches('.')
                            ),
                            Undelivered::NotSent(why) => {
                                format!("{}'s message wasn't sent. They'll be told: {why}", m.name)
                            }
                            Undelivered::Unsure(why) => format!(
                                "{}'s message may not have gone ({why}); they can send it again",
                                m.name
                            ),
                        });
                    }
                    if matches!(e, Undelivered::NotSent(_)) {
                        self.owed.borrow_mut().extend(spent);
                    }
                    frames.push(self.finish(&m.id, &h.id, e.ack()));
                    self.persist();
                }
            }
        }
        self.persist();
        (frames, result)
    }

    /// Send now the held messages of admitted members that would go without the host's Approve
    /// if they came now: the host or the agent asked turned on YOLO, or let the member's requests
    /// through, after they were held (or before this Mac's Yoke could tell). A Viewer's stay for
    /// the host to answer.
    pub fn release_passing(&mut self, sous: &dyn Sous) -> Vec<Frame> {
        // The room this project moved to holds them now.
        if self.closed {
            return Vec::new();
        }
        let (frames, result) = self.release_ready(sous, None);
        if let Err(e) = result {
            eprintln!("yoke: sending held messages that no longer wait: {e}");
        }
        frames
    }

    /// Send every held message of an admitted Owner or Collaborator that no longer waits for the
    /// host's Approve (`passes`, or `only_for_people`). `admission` is the member the caller tells
    /// itself why each of theirs still waits.
    fn release_ready(
        &mut self,
        sous: &dyn Sous,
        admission: Option<&str>,
    ) -> (Vec<Frame>, Result<(), String>) {
        self.look_for_room(sous);
        let mut frames = self.settle_going(sous);
        frames.extend(self.refuse_moved(sous));
        let changed: Vec<(Held, String)> = (self.room.held.iter())
            .filter_map(|h| Some((h.clone(), self.new_reason(h, sous)?)))
            .collect();
        for (h, why) in &changed {
            self.set_capped(h, Some(why.clone()));
            if admission != Some(h.member.as_str()) {
                let error = Some(why.clone());
                frames.push(self.ack(&h.id, &Ack::Held { error }));
            }
        }
        // Held for its agent's day, it now waits for the host's Approve instead (a new day, and
        // the agent no longer lets it through): its reason goes, and its sender hears so.
        let stale: Vec<Held> = (self.room.held.iter())
            .filter(|h| h.capped.is_some() && !self.still_capped(h, sous))
            .filter(|h| h.approved.is_none())
            .filter(|h| self.passes_held(h, sous).is_none())
            .cloned()
            .collect();
        for h in &stale {
            self.set_capped(h, None);
            if admission != Some(h.member.as_str()) {
                frames.push(self.ack(&h.id, &Ack::Held { error: None }));
            }
        }
        if !stale.is_empty() || !changed.is_empty() {
            self.persist();
        }
        // A new agent, or an Owner's own joining, goes only on the host's own Approve, which a
        // new agent may have had already.
        let ahead: BTreeMap<(String, String), Approval> = (self.room.held.iter())
            .filter(|h| h.offer.is_none() && self.hire_turn(h))
            .filter(|h| {
                // An approved agent whose asker is a Viewer by now is turned down as it goes.
                self.member(&h.member)
                    .is_some_and(|m| m.admitted && (m.role != RoomRole::Viewer || h.hire.is_some()))
            })
            .filter_map(|h| {
                let approval = (!self.still_capped(h, sous))
                    .then(|| (h.approved.clone()).or_else(|| self.passes_held(h, sous)))
                    .flatten()
                    .or_else(|| {
                        // What the host approved goes to its agent, once its day has room.
                        (h.approved.is_none() && self.only_for_people(h, sous))
                            .then_some(Approval::NotRequired)
                    })?;
                Some(((h.member.clone(), h.id.clone()), approval))
            })
            .collect();
        if ahead.is_empty() {
            return (frames, Ok(()));
        }
        let key = |h: &Held| (h.member.clone(), h.id.clone());
        let (sent, result) = self.release(|h| ahead.get(&key(h)).cloned(), sous);
        frames.extend(sent);
        (frames, result)
    }

    /// Once the project's chat is on its server, no message still held here can go: each admitted
    /// Owner's or Collaborator's is refused with where to write instead, and closed in the audit
    /// log if it shows there as waiting. They stay held while that can't be written. A new agent
    /// or an Owner's own joining still waits for the host's answer.
    fn refuse_moved(&mut self, sous: &dyn Sous) -> Vec<Frame> {
        let stuck: Vec<Held> = (self.room.held.iter())
            .filter(|h| {
                self.member(&h.member)
                    .is_some_and(|m| m.admitted && m.role != RoomRole::Viewer)
            })
            .filter(|h| held_moved(h, sous))
            .cloned()
            .collect();
        if stuck.is_empty() {
            return Vec::new();
        }
        let facts: Vec<_> = (stuck.iter().filter(|h| h.logged))
            .map(|h| {
                let name = "Yoke".to_string();
                let mut f = self.gate_fact(h, &Approval::WithdrawnBy { name: name.clone() });
                f.action = "Withdrawn: this project's chat moved to its server".into();
                f.actor = crate::audit::Actor {
                    name,
                    kind: "yoke".into(),
                    id: None,
                };
                f
            })
            .collect();
        if !facts.is_empty() && self.log_gate(&facts).is_err() {
            return Vec::new();
        }
        let mut frames = Vec::new();
        for h in stuck {
            (self.room.held).retain(|x| !(x.member == h.member && x.id == h.id));
            let error = CHAT_MOVED.into();
            frames.push(self.finish(&h.member, &h.id, Ack::Refused { error }));
        }
        self.persist();
        frames
    }

    /// Keep the host's `approval` with held `h`, which waits only for its agent's day or, for a
    /// new agent, its turn to start.
    fn set_approved(&mut self, h: &Held, approval: Approval) {
        let held = self.room.held.iter_mut();
        if let Some(x) = held
            .into_iter()
            .find(|x| x.member == h.member && x.id == h.id)
        {
            x.approved = Some(approval);
        }
    }

    /// Keep `why` with held `h` (or none), as its window and its sender are shown.
    fn set_capped(&mut self, h: &Held, why: Option<String>) {
        let held = self.room.held.iter_mut();
        if let Some(x) = held
            .into_iter()
            .find(|x| x.member == h.member && x.id == h.id)
        {
            x.capped = why;
        }
    }

    /// Send one held message now (the host approved it).
    pub fn approve(
        &mut self,
        member: &str,
        id: &str,
        sous: &dyn Sous,
    ) -> (Vec<Frame>, Result<(), String>) {
        if !self.member(member).is_some_and(|m| m.admitted) {
            return (Vec::new(), Err("admit them first".into()));
        }
        let mut frames = self.refuse_moved(sous);
        // Refused just now, or since the host's list was drawn.
        let refused = |d: &&Done| d.member == member && d.id == id;
        if (self.room.done.iter().find(refused))
            .is_some_and(|d| matches!(&d.ack, Ack::Refused { error } if error == CHAT_MOVED))
        {
            return (frames, Err(HELD_MOVED.into()));
        }
        let name = sous.host_name();
        let approved = Approval::ApprovedBy { name };
        let (sent, result) = self.release(
            |h| (h.member == member && h.id == id).then(|| approved.clone()),
            sous,
        );
        frames.extend(sent);
        (frames, result)
    }

    /// Deny one held message: it is never sent, and its guest is told the host declined it. It
    /// stays held when the denial can't be entered in the project's audit log.
    pub fn discard(
        &mut self,
        member: &str,
        id: &str,
        sous: &dyn Sous,
    ) -> (Vec<Frame>, Result<(), String>) {
        let mut out = self.settle_going(sous);
        let found = |h: &Held| h.member == member && h.id == id;
        // Sent meanwhile (its agent went to YOLO), withdrawn or denied already: the host is told.
        let Some(at) = self.room.held.iter().position(found) else {
            if self.dismiss_added(member, id) {
                return (out, Ok(()));
            }
            return (out, Err(NO_LONGER_WAITING.into()));
        };
        if self.hire_under_way(&self.room.held[at]) {
            return (out, Err(hires::HIRE_UNDER_WAY.into()));
        }
        let name = sous.host_name();
        let denied = Approval::DeniedBy { name };
        if self.enter(&self.room.held[at], &denied).is_err() {
            return (out, Err(DENIAL_NOT_LOGGED.into()));
        }
        let gone = self.room.held.remove(at);
        let mut error = DECLINED_SENT.to_string();
        let mut logged = DECLINED.to_string();
        if let Some(x) = gone.hire {
            // Approved and then given up on: its asker is told why it didn't start.
            if let Some(HireStart::Failed { error: why }) = x.start {
                logged.clone_from(&why);
                error = why;
            }
            let ask = OwnerAsk::Hire {
                name: x.name,
                backend: x.backend,
            };
            self.log_ask(member, &ask, &Err(logged));
        }
        if let Some(x) = gone.offer {
            let ask = OwnerAsk::OfferAgent {
                name: x.name,
                runtime: x.runtime,
                mac: x.mac,
                location_only: false,
                previous_mac: None,
            };
            self.log_ask(member, &ask, &Err(DECLINED.into()));
        }
        out.push(self.finish(member, id, Ack::Refused { error }));
        self.persist();
        (out, Ok(()))
    }

    /// The held requests that are in the thread already, since Yoke quit while an approved one was
    /// being sent: they wait for nothing more, and their senders hear how they stand.
    fn settle_going(&mut self, sous: &dyn Sous) -> Vec<Frame> {
        self.settle_days(sous);
        let mut frames = Vec::new();
        for h in self.room.held.clone() {
            if let Some(ack) = self.went_as(&h, sous) {
                (self.room.held).retain(|x| !(x.member == h.member && x.id == h.id));
                frames.push(self.finish(&h.member, &h.id, ack));
            }
        }
        if !frames.is_empty() {
            self.persist();
        }
        frames
    }

    /// Cancel `message` for `member`, who asked to: theirs still waiting for Approve is dropped
    /// unsent; any other is the thread's, which says who sent it.
    fn cancel_send(
        &mut self,
        member: &str,
        message: &str,
        sous: &dyn Sous,
    ) -> (Vec<Frame>, Result<Answer, String>) {
        let settled = self.settle_going(sous);
        let theirs = |h: &Held| h.member == member && h.id == message;
        if let Some(h) = self.room.held.iter().find(|h| theirs(h)) {
            if self.hire_under_way(h) {
                return (settled, Err(hires::HIRE_UNDER_WAY.into()));
            }
            // Only a request the log shows as waiting has an entry to close.
            if h.logged {
                let name = self.name_of(member);
                let by = Approval::WithdrawnBy { name: name.clone() };
                let mut f = self.gate_fact(h, &by);
                f.action = format!("Withdrawn: {name} cancelled it");
                f.actor = crate::audit::Actor::person(&Author::guest(member, &name));
                if self.log_gate(&[f]).is_err() {
                    return (settled, Err(CANCEL_NOT_LOGGED.into()));
                }
            }
            self.room.held.retain(|h| !theirs(h));
            let error = WITHDRAWN.to_string();
            let frame = self.finish(member, message, Ack::Refused { error });
            self.persist();
            return ([settled, vec![frame]].concat(), Ok(Answer::Cancelled));
        }
        // Approved, or cancelled, since their window last heard: follow it to where it is now.
        let done = (self.room.done.iter()).find(|d| d.member == member && d.id == message);
        let id = match done.map(|d| &d.ack) {
            Some(Ack::Sent { message }) => message.clone(),
            Some(Ack::Refused { error }) if error == WITHDRAWN => {
                return (settled, Ok(Answer::Cancelled))
            }
            Some(Ack::Refused { error }) => return (settled, Err(error.clone())),
            _ => message.to_string(),
        };
        let done = sous.cancel(&id, member).map(|()| Answer::Cancelled);
        (settled, done)
    }

    /// Close in the project's audit log each of `member`'s held requests it shows as waiting,
    /// now dropped unanswered: `remover` (the host or an invited Owner) removed them, or with none they stopped
    /// waiting. Call it before they leave the members, so their name is still known. A failed
    /// write is noted on the host and doesn't stop the removal.
    fn withdraw_held(&self, member: &str, remover: Option<&str>) {
        use crate::audit::{Actor, Fact};
        let name = self.name_of(member);
        let facts: Vec<Fact> = self
            .room
            .held
            .iter()
            .filter(|h| h.member == member && h.logged && !h.is_starting())
            .map(|h| {
                let by = remover.unwrap_or(&name).to_string();
                let mut f = self.gate_fact(h, &Approval::WithdrawnBy { name: by });
                if let Some(host) = remover {
                    f.action = format!("Withdrawn: {host} removed {name} from the project");
                } else if self.member(member).is_some_and(|m| m.admitted) {
                    f.action = format!("Withdrawn: {name} left the project");
                    f.actor = Actor::person(&Author::guest(member, &name));
                } else {
                    f.action = format!("Withdrawn: {name} stopped waiting to be let in");
                    f.actor = Actor::person(&Author::guest(member, &name));
                }
                f
            })
            .collect();
        if facts.is_empty() {
            return;
        }
        if let Err(e) = self.enter_facts(&facts) {
            crate::applog::write(&format!(
                "audit log for {}: couldn't enter {} withdrawn request(s): {e}",
                self.room.project,
                facts.len()
            ));
        }
    }

    /// A guest who gave up waiting for Admit, or someone let in who left the project: no card, no
    /// held messages. Not marked removed, so a new invite brings them back. An older relay never
    /// says someone let in left, so for them the relay's member list, read now, decides: one it
    /// still lists as let in stays. When it can't be read they stay too, their messages waiting
    /// until a list is read (`unchecked_leaves`).
    fn left(&mut self, id: &str, members: &dyn Members) {
        // Even if they are found to be in after all: they went, so it is from before.
        self.check_ins.forget(id);
        if self.member(id).is_some_and(|m| m.admitted) {
            // Also when they are back by now.
            self.owe_nothing(id);
            match members.list() {
                Ok(list) => {
                    self.write_members_read(&list, true);
                    // Listed but waiting (back through a single-use invite since): out too.
                    if !list.iter().any(|m| m.id == id && m.admitted) {
                        self.gone(id);
                    }
                    // It may also give them, or anyone else here, another role. It brings in no
                    // one new.
                    self.take_in(list, true, false);
                    return;
                }
                Err(e) => {
                    eprintln!("yoke: checking whether a member let in has left: {e}");
                    if !self.unchecked_leaves.iter().any(|u| u == id) {
                        self.unchecked_leaves.push(id.into());
                    }
                    return;
                }
            }
        }
        self.gone(id);
    }

    /// Notes that the relay took `m` out for the domain that let them in, for the People list.
    fn left_domain(&mut self, m: Member, domain: &str) {
        self.room.left_domain.retain(|l| l.id != m.id);
        self.room.left_domain.push(LeftDomain {
            id: m.id,
            name: m.name,
            photo: m.photo,
            domain: domain.into(),
        });
        let over = self.room.left_domain.len().saturating_sub(LEFT_DOMAIN_KEPT);
        self.room.left_domain.drain(..over);
        self.persist();
    }

    /// `left`, once it is settled that they did: no card, no held messages.
    fn gone(&mut self, id: &str) {
        self.drop_member(id);
        self.unlist(id);
    }

    /// Take `id` out of the members, with what they sent while they waited.
    fn drop_member(&mut self, id: &str) {
        self.check_ins.forget(id);
        self.withdraw_held(id, None);
        // A returnee who stops waiting is still removed on the relay, and here.
        if self.room.returned.iter().any(|r| r == id) {
            self.room.returned.retain(|r| r != id);
            self.room.revoked.push(id.into());
            self.changes += 1;
        }
        self.room.members.retain(|m| m.id != id);
        self.room.came.remove(id);
        self.room.held.retain(|h| h.member != id);
        self.drop_asking(id);
        self.room.key_asks.remove(id);
        self.owe_nothing(id);
        self.drop_unowned_agents();
    }

    /// `id` is out of the project, or new in it: no line from before is theirs.
    fn owe_nothing(&mut self, id: &str) {
        let (dir, project) = (&self.store_dir, &self.room.project);
        if let Err(e) = crate::channels::forget_earlier(dir, project, id) {
            eprintln!(
                "yoke: someone out of {project} is still in its channels' earlier lists: {e}"
            );
        }
        self.room.missed.retain(|_, who| {
            who.remove(id);
            !who.is_empty()
        });
    }

    /// The host's name for the project's audit log, as `config.json` has it.
    fn host_label(&self) -> String {
        crate::audit::host_name(&self.store_dir)
            .map(|n| crate::chat::display_name(&n))
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| "the owner".into())
    }

    /// Remove a member: the relay closes their sockets; their held messages go, each entered in
    /// the project's audit log as withdrawn by the host.
    pub fn revoke(&mut self, member: &str, members: &dyn Members) -> Result<(), String> {
        self.remove(member, members, "host", None)
    }

    /// `revoke`, for the invited Owner with member id `owner`, else for the host. `asked_by` goes
    /// in the removals log (`log_removal`).
    fn remove(
        &mut self,
        member: &str,
        members: &dyn Members,
        asked_by: &str,
        owner: Option<&str>,
    ) -> Result<(), String> {
        let said = members.revoke(member);
        self.log_removal(member, asked_by, owner, &said);
        let recorded = said?;
        let by = owner.map_or_else(|| self.host_label(), |o| self.name_of(o));
        self.withdraw_held(member, Some(&by));
        self.check_ins.forget(member);
        self.changes += 1;
        self.room.revoked.push(member.into());
        self.room.recorded.retain(|r| r != member);
        if recorded {
            self.room.recorded.push(member.into());
        }
        self.room.returned.retain(|r| r != member);
        self.room.members.retain(|m| m.id != member);
        self.room.came.remove(member);
        self.room.held.retain(|h| h.member != member);
        self.drop_asking(member);
        self.room.key_asks.remove(member);
        // One still unused may be to an address of theirs, which another account can hold by now.
        self.room.emailed_invites.clear();
        self.unlist(member);
        // In the removal's own write, so a key change follows it, and ends their device chain, even
        // after a crash or once they are let back in.
        self.taken_out(member);
        self.owe_nothing(member);
        self.drop_unowned_agents();
        self.persist();
        // A key change that fails here starts again at the next connect.
        if let Err(e) = self.drive_key_change(members, crate::chat::now_ms() / 1000) {
            eprintln!("yoke: changing the room's key after a removal: {e}");
        }
        Ok(())
    }

    pub fn is_closed(&self) -> bool {
        self.closed
    }

    pub fn cut_off(&mut self) {
        self.cut_off = true;
        self.lost_track();
    }

    pub fn is_cut_off(&self) -> bool {
        self.cut_off
    }

    /// Withdraw every invite, then remove every member on the relay, dropping
    /// each from the record once the relay confirms, then `close`. If the relay
    /// can't be told, the room stays open with its record (its token is the only
    /// way to finish later) and the first error is returned; `try_all` still
    /// tries every step first.
    pub fn shut(&mut self, members: &dyn Members, try_all: bool) -> Result<(), String> {
        if self.closed {
            return Ok(());
        }
        let mut first: Option<String> = None;
        // Invites first, so no one joins while members are being removed.
        for i in self.room.invites.clone() {
            match members.drop_invite(&i) {
                Ok(_) => {
                    self.room.invites.retain(|x| *x != i);
                    self.room.key_tokens.remove(&i);
                    self.room.links.retain(|l| l.id != i);
                }
                Err(e) => drop(first.get_or_insert(e)),
            }
        }
        if first.is_none() || try_all {
            match self.refresh(members) {
                // The relay has lost the room: nobody is left in it to remove.
                Err(e) if e == ROOM_GONE => {
                    let by = self.host_label();
                    for m in &self.room.members {
                        self.withdraw_held(&m.id, Some(&by));
                    }
                    self.room.members.clear();
                    self.room.came.clear();
                    self.room.held.clear();
                }
                Err(e) => drop(first.get_or_insert(e)),
                Ok(()) => {}
            }
        }
        for m in self.room.members.clone() {
            if first.is_some() && !try_all {
                break;
            }
            if let Err(e) = self.remove(&m.id, members, "close", None) {
                first.get_or_insert(e);
            }
        }
        self.persist();
        match first {
            None => self.close().map_err(|e| e.to_string()),
            Some(e) => Err(format!("sharing is still on: {e}")),
        }
    }

    /// The project's name, as the relay should keep it, while that isn't the one last sent.
    pub fn name_due(&self, name: &str) -> Option<String> {
        let name = crate::chat::display_name(name);
        let unsent = |n: &Option<String>| n.as_deref() != Some(name.as_str());
        (!name.is_empty() && unsent(&self.room.name_sent) && unsent(&self.name_refused))
            .then_some(name)
    }

    /// Count a failed read of the requests to join: true when the one before it failed too.
    pub fn join_read_failed(&mut self) -> bool {
        self.join_read_failures += 1;
        self.join_read_failures >= 2
    }

    /// A read of the requests to join went through.
    pub fn join_read_ok(&mut self) {
        self.join_read_failures = 0;
    }

    /// Record that the relay refused to keep `name`, so it isn't asked again until the name changes.
    pub fn name_refused(&mut self, name: String) {
        self.name_refused = Some(name);
    }

    /// Record that the relay keeps `name` as the project's name.
    pub fn name_kept(&mut self, name: String) {
        self.room.name_sent = Some(name);
        if let Err(e) = self.save() {
            eprintln!("yoke: saving the room after sending its name: {e}");
        }
    }

    /// How many thread events were already broadcast.
    pub fn shown(&self) -> usize {
        self.room.shown
    }

    /// Those of `events` broadcast already that go again now (`missed_now`), by place. What can't
    /// be read is left to `share_thread`, which then shares nothing.
    pub fn going_again(&mut self, events: &[Event]) -> BTreeSet<usize> {
        if self.room.missed.is_empty() || events.len() < self.room.shown {
            return BTreeSet::new();
        }
        let view = crate::channels::view(&self.store_dir, &self.room.project);
        let written = crate::channels::written(&self.store_dir, &self.room.project);
        match (view, written) {
            (Ok(view), Ok(written)) => {
                let written = written.through(&view, events);
                self.missed_now(events, &view, &written)
            }
            _ => BTreeSet::new(),
        }
    }

    /// `share_thread` with every line ready to go again.
    #[cfg(test)]
    pub(crate) fn broadcast(&mut self, events: &[Event]) -> Vec<Frame> {
        self.share_thread(events, None)
    }

    /// Thread events not yet broadcast, as `event` frames, and a private channel's as `channel`
    /// frames sealed with that channel's key, after handing its people the keys they lack
    /// (`channel_keys`). An `event` says which channel it is in (`Placed`). Runs with the room
    /// locked (from `apply`), which holds up the relay connection: keep it fast, and do slow work
    /// in `Gathered::shrink`.
    ///
    /// Of the lines to go again, only those in `ready` go (all of them for `None`).
    fn share_thread(&mut self, events: &[Event], ready: Option<&BTreeSet<usize>>) -> Vec<Frame> {
        // Nothing seals while the room is frozen (`frozen`); what was held goes once it isn't,
        // as `shown` hasn't moved.
        if self.frozen() {
            return Vec::new();
        }
        // Read after `events`: a message sent in a channel is recorded there before it is
        // written to the thread (`chat_send`), so each of `events` is placed by now.
        // Without knowing which messages are private, none is shared; the next round tries again.
        let mut view = match crate::channels::view(&self.store_dir, &self.room.project) {
            Ok(v) => v,
            Err(e) => {
                eprintln!(
                    "yoke: the room waits to share the thread: its channels can't be read: {e}"
                );
                return Vec::new();
            }
        };
        let from = self.room.shown.min(events.len());
        if self.room.placed_before.is_none() {
            let placed = (events[..from].iter().rev())
                .filter_map(|e| Some((crate::channels::message_of(e)?, e)))
                .filter_map(|(m, e)| {
                    Some((m.into(), crate::channels::added_of(&view, e)?.id.clone()))
                });
            let mut before = BTreeMap::new();
            for (message, channel) in placed {
                if before.len() == PLACED_BEFORE_MAX {
                    break;
                }
                before.insert(message, channel);
            }
            self.room.placed_before = Some(before);
        }
        let since = (*self.room.shared_from.get_or_insert(from)).min(events.len());
        let private = crate::chat::private_ids(events);
        let stays =
            |e: &Event| crate::chat::stays_on_this_mac(e) || crate::chat::host_only(e, &private);
        // Of the messages moved to another channel, those the room was sent, or is about to be.
        let sent: BTreeSet<&str> = (events[since..].iter())
            .filter(|e| !stays(e))
            .filter_map(crate::channels::shown_by)
            .collect();
        view.moves.retain(|m, _| sent.contains(m.as_str()));
        // Which of the new events were written in private, or are for a message that was, and for
        // whom.
        let mut written = match crate::channels::written(&self.store_dir, &self.room.project) {
            Ok(w) => w,
            Err(e) => {
                eprintln!("yoke: the room waits to share the thread: what was private in its channels can't be read: {e}");
                return Vec::new();
            }
        };
        if !written.1.is_empty() {
            let sent = sent_threads(&events[since..], &written.1);
            written.1.retain(|root, _| sent.contains(root));
        }
        // Lines to go again are looked up the same way, with nothing new in the thread too.
        if from < events.len() || !written.1.is_empty() || !self.room.missed.is_empty() {
            written = written.through(&view, events);
        }
        // Whose keys are needed: each private channel's, and those of each earlier time a line still
        // to go belongs to.
        let mut spells: BTreeMap<(String, usize), SpellReaders> = BTreeMap::new();
        let mut again = self.missed_now(events, &view, &written);
        again.retain(|at| ready.is_none_or(|r| r.contains(at)));
        for s in view.channels.iter().filter_map(|c| written.now(c)) {
            let people = s.people.to_vec();
            let readers = BTreeSet::new();
            spells.insert(
                (s.channel.id.clone(), s.nth),
                SpellReaders { people, readers },
            );
        }
        let lines = (events.iter().enumerate())
            .filter(|(at, e)| {
                (*at >= from || again.contains(at)) && !crate::chat::stays_on_this_mac(e)
            })
            .filter_map(|(at, e)| crate::channels::private_at(&view, &written, at, e));
        for s in lines {
            let going = spells.entry((s.channel.id.clone(), s.nth)).or_default();
            going.people = s.people.to_vec();
            going.readers.insert(self.readers(&s));
        }
        let mut out = self.channel_keys(&view, &written, spells, events);
        let mut names = answer_names::AnswerNames::new(events, &view, &written, since);
        for at in again {
            let Some(e) = fit_event(names.named(at)) else {
                continue;
            };
            let Some(spell) = crate::channels::private_at(&view, &written, at, &e) else {
                let let_in = self.all_let_in();
                out.push(self.share_open(&view, at, &e, &let_in));
                if let Some(who) = self.room.missed.get_mut(&at) {
                    who.retain(|m| !let_in.contains(m));
                }
                continue;
            };
            let readers = self.readers(&spell);
            let Some(key) = self.channel_key(&spell, &readers) else {
                continue;
            };
            out.push(self.out_with(&key, CHANNEL, &format!("e{at}"), &e));
            if let Some(key) = crate::front_facts::key_of(&e) {
                note_heard(&mut self.room.heard, &spell.channel.id, &readers, key);
            }
            if let Some(who) = self.room.missed.get_mut(&at) {
                who.retain(|m| !readers.contains(m));
            }
        }
        self.room.missed.retain(|_, who| !who.is_empty());
        let mut shown = events.len();
        let let_in = self.all_let_in();
        for (i, e) in events[from..].iter().enumerate() {
            if stays(e) {
                continue;
            }
            let Some(e) = fit_event(names.named(from + i)) else {
                eprintln!("yoke: a thread event is too big to share with the room");
                continue;
            };
            let id = format!("e{}", from + i);
            let Some(spell) = crate::channels::private_at(&view, &written, from + i, &e) else {
                out.push(self.share_open(&view, from + i, &e, &let_in));
                continue;
            };
            // Until the relay's hello says what it carries, the thread waits here.
            if self.me.is_none() {
                shown = from + i;
                break;
            }
            // Without a relay that carries both the keys and the frames, it stays on this Mac.
            let readers = self.readers(&spell);
            match self.channel_key(&spell, &readers) {
                Some(key) if self.channel_relay && self.dm_relay => {
                    out.push(self.out_with(&key, CHANNEL, &id, &e));
                    if let Some(key) = crate::front_facts::key_of(&e) {
                        note_heard(&mut self.room.heard, &spell.channel.id, &readers, key);
                    }
                    // Written while its channel was open, it is for everyone, those waiting for
                    // Admit included: once let in, they are sent the last day's open lines too.
                    let all = (self.room.members.iter())
                        .filter(|_| spell.was_open)
                        .map(|m| m.id.as_str());
                    let missed: BTreeSet<String> = (spell.meant.iter().copied())
                        .chain(all)
                        .filter(|m| self.owed(m) && !readers.contains(*m))
                        .map(String::from)
                        .collect();
                    if !missed.is_empty() {
                        self.room.missed.insert(from + i, missed);
                    }
                }
                _ => eprintln!(
                    "yoke: a message in a private channel stays on this Mac: the project's server can't carry it yet"
                ),
            }
        }
        self.room.shown = shown;
        self.persist();
        out
    }

    /// Event `n` as a Yoke that doesn't say its channel sends it.
    #[cfg(test)]
    pub(crate) fn out_event_for_test(&self, n: usize, e: &Event) -> Frame {
        self.out("event", &format!("e{n}"), e)
    }

    /// As left by such a Yoke, which sent the first `shown` events.
    #[cfg(test)]
    pub(crate) fn sent_by_an_older_yoke_for_test(&mut self, shown: usize) {
        self.room.shown = shown;
        self.room.placed_before = None;
        self.room.shared_from = None;
    }

    /// The messages `member` can't read: those in private channels they aren't in, those with a
    /// line that belongs to a time their channel was private without them, and those their sender
    /// deleted. A message is hidden whole.
    pub(crate) fn hidden_from(&self, member: &str) -> crate::bridge::Result<BTreeSet<String>> {
        let view = crate::channels::view(&self.store_dir, &self.room.project)?;
        let written = crate::channels::written(&self.store_dir, &self.room.project)?;
        let events = crate::chat::Threads::new(&self.store_dir).load(&self.room.project)?;
        let written = written.through(&view, &events);
        Ok(hidden_messages(&view, &written, &events, member))
    }

    /// `e`, line `at` of the thread, for everyone let in, `let_in`.
    fn share_open(
        &mut self,
        view: &crate::channels::View,
        at: usize,
        e: &Event,
        let_in: &BTreeSet<String>,
    ) -> Frame {
        if let Some(key) = crate::front_facts::key_of(e) {
            let channel = crate::front_facts::channel_of(view, e);
            note_heard(&mut self.room.heard, &channel, let_in, key);
        }
        let channel = crate::channels::added_of(view, e).map(|c| c.id.clone());
        self.out("event", &format!("e{at}"), &Placed { event: e, channel })
    }

    /// The lines in `missed` that someone who missed them may read now, once the relay is known to
    /// carry them. Someone who left or was removed is owed none, and none is owed in a channel that
    /// is gone.
    fn missed_now(
        &mut self,
        events: &[Event],
        view: &crate::channels::View,
        written: &crate::channels::Written,
    ) -> BTreeSet<usize> {
        if self.me.is_none() || !self.channel_relay || !self.dm_relay {
            return BTreeSet::new();
        }
        let mut missed = std::mem::take(&mut self.room.missed);
        let mut now = BTreeSet::new();
        missed.retain(|at, who| {
            who.retain(|m| self.owed(m));
            let line = events.get(*at);
            let Some(e) = line.filter(|e| crate::channels::added_of(view, e).is_some()) else {
                return false;
            };
            if written.deleted(e) {
                return false;
            }
            // One written while its channel was open is everyone's once it is open again.
            let readers = match crate::channels::private_at(view, written, *at, e) {
                Some(spell) => self.readers(&spell),
                None => self.all_let_in(),
            };
            if !readers.is_disjoint(who) {
                now.insert(*at);
            }
            !who.is_empty()
        });
        self.room.missed = missed;
        now
    }

    /// Someone who can still be owed what they missed: in the room and not removed, also while they
    /// wait for Admit again, as they do after a link that gives them more.
    fn owed(&self, id: &str) -> bool {
        self.member(id).is_some() && !self.room.revoked.iter().any(|r| r == id)
    }

    /// Who of those let in may read the line `spell` was asked about.
    fn readers(&self, spell: &crate::channels::Spell) -> BTreeSet<String> {
        (spell.readers().into_iter())
            .filter(|m| self.let_in(m))
            .map(String::from)
            .collect()
    }

    /// The key a line of `spell` for `readers` is sealed with now: the one for just them
    /// (`ChannelKeys::wider`), or else that time's newest. Always at epoch 0: a Yoke without
    /// private channels reads a higher one as a newer room key it lacks.
    fn channel_key(
        &self,
        spell: &crate::channels::Spell,
        readers: &BTreeSet<String>,
    ) -> Option<RoomKey> {
        let k = (self.room.channel_keys).get(&spell_id(&spell.channel.id, spell.nth))?;
        let wider = (k.wider.iter()).find_map(|(r, key)| (r == readers).then_some(key));
        RoomKey::decode(wider.or(k.keys.last())?)
    }

    /// Keep each private channel's keys in step with its people, and hand each member let in
    /// the keys of the private channels they are in and the list of channels they can read: one
    /// they aren't in is never named to them. A channel gets its first key when it
    /// becomes private; removing someone from it, or from the room, starts a new key that only
    /// those still in it are handed, so they alone can open what comes after. Someone added is
    /// handed all of the keys since it became private. One opened and made private again has keys
    /// of its own for that time, so those it is for now can't open what was said before. Each
    /// member's set goes as one `dm` frame, routed to them alone, when it changes and again each day
    /// it is unchanged. `spells` is each time a channel was private that is needed: those that are
    /// now, and those over with lines still to go, whose people keep the keys until they have gone.
    /// Lines of one over for more people than it was for last get a key of their own, which is all
    /// that someone taken out before it was over is handed.
    /// Persisted by the caller.
    fn channel_keys(
        &mut self,
        view: &crate::channels::View,
        written: &crate::channels::Written,
        spells: BTreeMap<(String, usize), SpellReaders>,
        events: &[Event],
    ) -> Vec<Frame> {
        (self.room.channel_keys).retain(|id, _| {
            view.channels
                .iter()
                .any(|c| Some(&*c.id) == id.split('@').next())
        });
        let private: Vec<(String, String, SpellReaders)> = (spells.into_iter())
            .map(|((channel, nth), mut going)| {
                going.people.retain(|p| self.let_in(p));
                (spell_id(&channel, nth), channel, going)
            })
            .collect();
        for (id, k) in &mut self.room.channel_keys {
            if !private.iter().any(|(needed, ..)| needed == id) {
                k.wider.clear();
            }
        }
        for (id, _, SpellReaders { people, readers }) in &private {
            let k = self.room.channel_keys.entry(id.clone()).or_default();
            for readers in readers {
                let last = readers.iter().all(|r| people.contains(r));
                if !last && !k.wider.iter().any(|(r, _)| r == readers) {
                    k.wider.push((readers.clone(), RoomKey::random().encode()));
                }
            }
            if k.keys.is_empty() || k.holders.iter().any(|h| !people.contains(h)) {
                k.keys.push(RoomKey::random().encode());
                k.holders = people.clone();
            } else {
                for p in people {
                    if !k.holders.contains(p) {
                        k.holders.push(p.clone());
                    }
                }
            }
        }
        let Some(me) = self
            .me
            .clone()
            .filter(|_| self.dm_relay && self.channel_relay)
        else {
            return Vec::new();
        };
        let now = crate::chat::now_ms();
        let mut out = Vec::new();
        let members: Vec<String> = (self.room.members.iter())
            .map(|m| m.id.clone())
            .filter(|m| self.let_in(m))
            .collect();
        for member in members {
            let mut keys: BTreeMap<String, Vec<String>> = BTreeMap::new();
            for (id, channel, going) in &private {
                let Some(k) = self.room.channel_keys.get(id) else {
                    continue;
                };
                let all = going.people.contains(&member).then_some(&k.keys);
                let own = (k.wider.iter()).filter(|(readers, _)| readers.contains(&member));
                let theirs = (all.into_iter().flatten()).chain(own.map(|(_, key)| key));
                for key in theirs {
                    (keys.entry(channel.clone()).or_default()).push(key.clone());
                }
            }
            let mut shared = self.shared_channels(view, written, &member);
            if !shared.threads.is_empty() || !shared.placed.is_empty() {
                let hidden = hidden_messages(view, written, events, &member);
                shared.threads.retain(|root, _| !hidden.contains(root));
                // A moved one was everyone's when it moved, and left out it would show in General.
                let moved = &shared.moved;
                (shared.placed).retain(|m, _| !hidden.contains(m) || moved.contains(m));
            }
            let handed = crate::dm::Sealed::Channels {
                from: me.clone(),
                to: member.clone(),
                keys,
                shared: Some(shared),
            };
            let mut h = DefaultHasher::new();
            serde_json::to_string(&handed)
                .expect("serializable")
                .hash(&mut h);
            let hash = h.finish();
            let fresh = (self.room.channel_told.get(&member))
                .is_some_and(|t| t.hash == hash && now < t.at + CHANNEL_KEYS_RESEND_MS);
            if fresh {
                continue;
            }
            out.push(crate::dm::seal(
                &self.key,
                Sender::Host,
                &self.room.room,
                &handed,
            ));
            self.room
                .channel_told
                .insert(member, Told { hash, at: now });
        }
        // Someone no longer let in is handed nothing more, and starts afresh if they come back.
        let room = &self.room;
        let gone: Vec<String> = (room.channel_told.keys())
            .filter(|m| !room.members.iter().any(|x| &x.id == *m))
            .cloned()
            .collect();
        for m in gone {
            self.room.channel_told.remove(&m);
        }
        let mut readers = std::mem::take(&mut self.room.channel_readers);
        readers.retain(|m| self.let_in(m));
        self.room.channel_readers = readers;
        let mut refusers = std::mem::take(&mut self.room.ask_refusers);
        refusers.retain(|m| self.let_in(m));
        self.room.ask_refusers = refusers;
        out
    }

    /// The project's channels as `member` may see them.
    fn shared_channels(
        &self,
        view: &crate::channels::View,
        written: &crate::channels::Written,
        member: &str,
    ) -> crate::dm::SharedChannels {
        let channels = crate::channels::shared_with(view, member, |p| self.let_in(p));
        let people = channels.iter().flat_map(|c| c.people.iter().flatten());
        let names = people.map(|p| (p.clone(), self.name_of(p))).collect();
        let reads = |channel: &String| channels.iter().any(|c| &c.id == channel);
        let mut placed: BTreeMap<String, String> = (self.room.placed_before.iter().flatten())
            .filter(|(message, channel)| reads(channel) && !view.moves.contains_key(*message))
            .map(|(message, channel)| (message.clone(), channel.clone()))
            .collect();
        for message in view.moves.keys() {
            if let Some(channel) = view.placed.get(message) {
                // One they can't read now isn't named, only that it is none of theirs.
                let said = if reads(channel) { channel } else { "-" };
                placed.insert(message.clone(), said.into());
            }
        }
        crate::dm::SharedChannels {
            threads: crate::channels::threads_shared(view, written, &channels, member),
            channels,
            names,
            placed,
            moved: view.moves.keys().cloned().collect(),
        }
    }

    /// Send both snapshots again at the next round, changed or not.
    pub fn forget_snapshots(&mut self) {
        self.room.snapshots.clear();
    }

    /// A `beads` or `agents` snapshot, if it changed since the last one sent.
    pub fn snapshot(&mut self, kind: &str, value: &serde_json::Value) -> Option<Frame> {
        self.snapshot_with(kind, value, None, None)
    }

    /// As `snapshot`; the beads carry `accountable`, the host's name and picks, when given:
    /// `{host, people, chosen, defaults, viewers}`, `people` being who may be Accountable by the
    /// host's record and `viewers` the Viewers to @mention (`viewer_names`). `defaults` holds, for
    /// each task whose default turns on a chat message it cites, that default as the host's Mac
    /// works it out from `events`: a guest's copy of the chat may lack the message or read its
    /// author differently.
    fn snapshot_with(
        &mut self,
        kind: &str,
        value: &serde_json::Value,
        accountable: Option<&(String, BTreeMap<String, Entry>)>,
        events: Option<&[Event]>,
    ) -> Option<Frame> {
        if kind == "agents" {
            self.note_agents(value);
        }
        let fitted;
        let value = if kind == "beads" {
            // What changed and who is Accountable share the frame with the beads: their room is
            // kept first, and only the picks for beads that fit go.
            let latest = &self.room.changes.latest;
            let changes = serde_json::json!(latest);
            let added = &self.room.changes.added;
            let added_json = serde_json::json!(added);
            let ids = bead_ids(value);
            let extra = accountable.map(|(host, all)| {
                let people = crate::accountable::people(host, &self.room.members);
                let choices = crate::accountable::choices(host, &self.room.members);
                let picks = all.iter().filter(|(b, _)| ids.contains(*b));
                // Names for a guest from before ids; each pick's member id, and one choice per
                // person, for one that tells people who share a name apart.
                let chosen: BTreeMap<_, _> = picks.clone().map(|(b, e)| (b, e.name())).collect();
                let chosen_ids: BTreeMap<_, _> =
                    picks.filter_map(|(b, e)| Some((b, e.id()?))).collect();
                let project = crate::accountable::project_accountable(all, host, &choices);
                let mut a = serde_json::json!({
                    "host": host,
                    "people": people,
                    "choices": choices,
                    "chosen": chosen,
                    "chosen_ids": chosen_ids,
                    "project": project,
                });
                let defaults = events.map_or_else(BTreeMap::new, |events| {
                    let beads: Vec<crate::beads::Bead> = Vec::deserialize(value)
                        .map_err(|e| eprintln!("yoke: the room's Accountable defaults: {e}"))
                        .unwrap_or_default();
                    let by_id = beads.iter().map(|b| (b.id.as_str(), b)).collect();
                    (beads.iter())
                        .filter_map(|b| {
                            let (found, cites) = crate::accountable::default_for(
                                b,
                                &by_id,
                                all,
                                host,
                                &self.room.members,
                                &self.room.member_names,
                                |id| crate::task_changes::message_author(events, id),
                            );
                            cites.then(|| (b.id.clone(), found))
                        })
                        .collect()
                });
                if !defaults.is_empty() {
                    a["defaults"] = serde_json::json!(defaults);
                }
                let viewers = self.viewer_names();
                if !viewers.is_empty() {
                    a["viewers"] = serde_json::json!(viewers);
                }
                a
            });
            let reserve = extra.as_ref().map_or(0, |a| a.to_string().len() + 20);
            let news = changes.to_string().len() + added_json.to_string().len() + 40;
            let mut v = fit_beads_within(value, reserve + news);
            let kept = bead_ids(&v["beads"]);
            self.shared = Some(kept.clone());
            if !latest.is_empty() {
                v["changes"] = changes;
            }
            if !added.is_empty() {
                v["added"] = added_json;
            }
            if let Some(mut a) = extra {
                for key in ["chosen", "chosen_ids", "defaults"] {
                    if let Some(of) = a.get_mut(key).and_then(|v| v.as_object_mut()) {
                        of.retain(|b, _| kept.contains(b));
                    }
                }
                v["accountable"] = a;
            }
            fitted = v;
            &fitted
        } else if kind == "agents" {
            // Owners' approved agents, each under its person, for every member's panel.
            let mut v = value.clone();
            if let Some(o) = v.as_object_mut() {
                o.insert("owner_agent_mac".into(), serde_json::json!(true));
                if !self.room.owner_agents.is_empty() {
                    o.insert(
                        "owner_agents".into(),
                        serde_json::json!(self.shared_owner_agents(false)),
                    );
                }
            }
            fitted = v;
            &fitted
        } else {
            value
        };
        if value.to_string().len() > MAX_PLAIN {
            eprintln!("yoke: the room's {kind} snapshot is too big to send");
            return None;
        }
        let mut h = DefaultHasher::new();
        value.to_string().hash(&mut h);
        let hash = h.finish();
        if self.room.snapshots.get(kind) == Some(&hash) {
            self.note_sent(kind, hash, value);
            return None;
        }
        self.room.snapshots.insert(kind.into(), hash);
        let to = self.all_let_in();
        self.room.snapshots_to.insert(kind.into(), to);
        self.note_sent(kind, hash, value);
        self.persist();
        Some(self.out(kind, &format!("{kind}-{hash:x}"), value))
    }

    /// Frames for what `gather` found. Runs with the room locked, which holds up the relay
    /// connection (`relay::session`): keep it fast. Slow work (process calls, image conversion)
    /// goes in `gather` or `Gathered::shrink`, which run unlocked; take the guard for `shrink`'s
    /// `from` in a statement of its own, or it is held for the whole call.
    pub fn apply(&mut self, g: Gathered) -> Vec<Frame> {
        if self.closed {
            return Vec::new();
        }
        // A thread read before a slow look at the tasks can be behind one already broadcast.
        let news = (g.events.as_ref()).filter(|e| !g.looked || e.len() >= self.room.shown);
        let mut out = news.map_or_else(Vec::new, |e| self.share_thread(e, Some(&g.again)));
        out.extend(self.hired());
        for (kind, v) in g.snapshots {
            if kind == "registry"
                && (!self.registry_supported || v["project_id"] != self.room.project)
            {
                continue;
            }
            if kind == "beads" {
                self.beads = v.is_array().then(|| bead_ids(&v).into_iter().collect());
                // While whom they concern can't be read, nothing is noted: the next look compares
                // with the last one that could.
                if let (Some(picks), Some(events), Ok(beads)) =
                    (&g.picks, &g.events, Vec::deserialize(&v))
                {
                    let look = Look {
                        beads: &beads,
                        asks: &g.asks,
                        picks,
                        events,
                        members: &self.room.members,
                        member_names: &self.room.member_names,
                    };
                    self.room.changes.note(&look, crate::chat::now_ms());
                }
            }
            out.extend(self.snapshot_with(kind, &v, g.accountable.as_ref(), g.events.as_deref()));
        }
        out
    }

    /// One round of the room's own polling, as `gather` then `apply`.
    pub fn tick(&mut self, sous: &dyn Sous, snapshots: bool) -> Vec<Frame> {
        if self.frozen() {
            return Vec::new();
        }
        let found = gather(sous, snapshots, &|beads| self.due(beads));
        self.apply(found)
    }

    /// The tasks whose comments `gather` reads for the next `apply` (`Changes::due`).
    pub fn due(&self, beads: &[crate::beads::Bead]) -> Vec<String> {
        self.room.changes.due(beads)
    }
}

/// What a round of the room's polling found: the thread, and with `snapshots`
/// the beads and agents. Slow (kitchen, ssh, bd), so it runs without the room locked.
pub struct Gathered {
    events: Option<Vec<Event>>,
    /// The places of the lines to go again that `shrink` is done with.
    again: BTreeSet<usize>,
    /// Whether it read the snapshots too.
    looked: bool,
    snapshots: Vec<(&'static str, serde_json::Value)>,
    picks: Option<Picks>,
    accountable: Option<(String, BTreeMap<String, Entry>)>,
    /// What the comments of the tasks `due` named cite, for those tried (`Look::asks`).
    asks: BTreeMap<String, Option<Vec<String>>>,
}

impl Gathered {
    /// The thread events gathered to share with the room, if any.
    pub(crate) fn events(&self) -> Option<&[Event]> {
        self.events.as_deref()
    }

    /// Make the images in events from `from` on, and at `again`, smaller where one is too big for a
    /// frame (`chat::shrink_images`). Slow, so it runs without the room locked; once `give_up` says
    /// so it stops. What is still too big gets `fit_event`'s notice, except that a line to go again
    /// waits for the next look when time ran out on it and it wasn't the first tried in this one.
    pub fn shrink(&mut self, from: usize, again: &BTreeSet<usize>, give_up: &dyn Fn() -> bool) {
        self.shrink_by(from, again, give_up, &|text, excess| {
            crate::chat::shrink_images(text, excess, give_up)
        });
    }

    /// `shrink`, with `smaller` making a text's images take that many fewer bytes.
    fn shrink_by(
        &mut self,
        from: usize,
        again: &BTreeSet<usize>,
        give_up: &dyn Fn() -> bool,
        smaller: &dyn Fn(&str, usize) -> String,
    ) {
        let mut tried = false;
        let size = |e: &Event| serde_json::to_string(e).map_or(usize::MAX, |s| s.len());
        let events = self.events.iter_mut().flatten().enumerate();
        let (new, sent): (Vec<_>, Vec<_>) = events
            .filter(|(at, _)| *at >= from || again.contains(at))
            .partition(|(at, _)| *at >= from);
        for (at, e) in new.into_iter().chain(sent) {
            let excess = size(e).saturating_sub(MAX_PLAIN);
            if at < from && excess > 0 && give_up() {
                continue;
            }
            if let Event::Sent { text, .. }
            | Event::Reply { text, .. }
            | Event::Posted { text, .. }
            | Event::Bot { text, .. } = e
            {
                if excess > 0 && !give_up() {
                    *text = smaller(text, excess);
                    // A line that can wait does, unless it had all the time there is.
                    if at < from && tried && give_up() {
                        continue;
                    }
                    tried = true;
                }
            }
            if at < from {
                self.again.insert(at);
            }
        }
    }
}

/// The most tasks whose comments one look reads.
const ASKS_PER_LOOK: usize = 8;
/// After this long reading comments, a look starts no more reads: a read can take seconds on a
/// busy tracker, and the next look waits for this one. One read already started still runs to
/// its end.
const ASKS_FOR: std::time::Duration = std::time::Duration::from_secs(2);

/// `due`: which tasks' comments to read, given the beads just read (`HostRoom::due`).
pub fn gather(
    sous: &dyn Sous,
    snapshots: bool,
    due: &dyn Fn(&[crate::beads::Bead]) -> Vec<String>,
) -> Gathered {
    // Read even for a project on its server: reading it collects the agents' replies.
    let events = sous
        .thread()
        .map_err(|e| eprintln!("yoke: reading the room's thread: {e}"))
        .ok()
        .filter(|_| !sous.on_server());
    let mut snaps = Vec::new();
    let mut picks = None;
    let mut accountable = None;
    let mut asks = BTreeMap::new();
    if snapshots {
        if let Some(registry) = sous.registry() {
            snaps.push(("registry", serde_json::json!(registry)));
        }
        let beads = sous.beads();
        if let Ok(list) = beads.as_ref().map(Vec::<crate::beads::Bead>::deserialize) {
            let mut tasks = list.map(|list| due(&list)).unwrap_or_default();
            // Each is a bd call: after a bulk close, the rest are read at the next looks. A task
            // not read here is absent from `asks`, so it stays due without counting as a failure.
            tasks.truncate(ASKS_PER_LOOK);
            let until = std::time::Instant::now() + ASKS_FOR;
            for task in &tasks {
                if std::time::Instant::now() >= until {
                    break;
                }
                asks.extend(sous.asks(std::slice::from_ref(task)));
            }
        }
        // After the tasks, which can take seconds to read: someone picked before a task changed
        // is then always among those told.
        picks = sous.picks();
        accountable = sous.accountable();
        let ids = beads.as_ref().map(bead_ids).unwrap_or_default();
        let agents = sous.agents(&ids);
        for (kind, v) in [("beads", beads), ("agents", agents)] {
            match v {
                Ok(v) => snaps.push((kind, v)),
                Err(e) => eprintln!("yoke: room {kind} snapshot: {e}"),
            }
        }
    }
    Gathered {
        again: BTreeSet::new(),
        events,
        looked: snapshots,
        snapshots: snaps,
        picks,
        accountable,
        asks,
    }
}

/// The most plaintext a frame may carry: the relay takes bodies up to 256 KiB
/// of base64 (id, nonce and tag included), about 196 KB before encoding.
pub const MAX_PLAIN: usize = 190_000;

/// The `beads` snapshot as `{beads, omitted}`: open beads first, then closed
/// ones, as many as fit in a frame; `omitted` counts the rest.
pub fn fit_beads(list: &serde_json::Value) -> serde_json::Value {
    fit_beads_within(list, 0)
}

/// `fit_beads`, leaving `reserve` bytes of the frame for what goes with the beads.
fn fit_beads_within(list: &serde_json::Value, reserve: usize) -> serde_json::Value {
    let all = list.as_array().cloned().unwrap_or_default();
    let (open, closed): (Vec<_>, Vec<_>) = all.into_iter().partition(|b| b["status"] != "closed");
    let (mut beads, mut size, mut omitted, mut omitted_open) = (Vec::new(), 60, 0, 0);
    for mut b in open.into_iter().chain(closed) {
        // Why a task was closed is the host's own record, read only by its Deploy tab.
        if let Some(b) = b.as_object_mut() {
            b.remove("close_reason");
        }
        let n = b.to_string().len() + 1;
        if size + n + reserve > MAX_PLAIN {
            omitted += 1;
            if b["status"] != "closed" {
                omitted_open += 1;
            }
            continue;
        }
        size += n;
        beads.push(b);
    }
    // How many of those were open: a guest's view of the agents' line needs every open one.
    serde_json::json!({"beads": beads, "omitted": omitted, "omitted_open": omitted_open})
}

/// An event as the room gets it, small enough for one frame: an oversized context is left
/// out, then an overlong text cut, each saying so. None if even that won't fit. A message's
/// kitchen ticket id is the host's own bookkeeping and stays on the Mac.
pub(crate) fn fit_event(mut e: Event) -> Option<Event> {
    if let Event::Posted { file, text, .. } = &mut e {
        // Saved delivery notes from earlier builds may still contain host diagnostics.
        if let Some((label, _)) = text
            .strip_prefix("Yoke couldn't confirm that ")
            .and_then(|status| status.split_once(" got this message ("))
            .filter(|_| crate::chat::is_unconfirmed_file(file))
        {
            *text = crate::chat::unconfirmed_note(label);
        }
    }
    if let Event::Sent { ticket, .. } = &mut e {
        *ticket = None;
    }
    // A ticket's link is for whoever filed it.
    crate::help_tickets::clean(&mut e);
    let size = |e: &Event| serde_json::to_string(e).map_or(usize::MAX, |s| s.len());
    if size(&e) <= MAX_PLAIN {
        return Some(e);
    }
    if let Event::Sent { text, .. }
    | Event::Reply { text, .. }
    | Event::Posted { text, .. }
    | Event::Bot { text, .. } = &mut e
    {
        *text = crate::chat::text_with_image_notice(text, "[Image not shown: too large to share]");
    }
    if size(&e) <= MAX_PLAIN {
        return Some(e);
    }
    let mut notes = String::new();
    if let Event::Sent {
        context: context @ Some(_),
        ..
    } = &mut e
    {
        *context = None;
        notes.push_str("\n\n[Its context was too long to share.]");
    }
    let (Event::Sent { text, .. }
    | Event::Reply { text, .. }
    | Event::Posted { text, .. }
    | Event::AgentChat { text, .. }
    | Event::Bot { text, .. }) = &mut e
    else {
        // A cancel has no text and always fits.
        return Some(e);
    };
    let whole = std::mem::take(text);
    *text = notes.clone();
    if size(&e) > MAX_PLAIN {
        return None;
    }
    let with_notes = |e: &mut Event, body: &str, notes: &str| {
        if let Event::Sent { text, .. }
        | Event::Reply { text, .. }
        | Event::Posted { text, .. }
        | Event::AgentChat { text, .. }
        | Event::Bot { text, .. } = e
        {
            *text = format!("{body}{notes}");
        }
    };
    with_notes(&mut e, &whole, &notes);
    if size(&e) <= MAX_PLAIN {
        return Some(e);
    }
    notes.insert_str(0, "\n\n[Cut here: too long to share.]");
    with_notes(&mut e, "", &notes);
    // What each character adds to the JSON, escaped.
    let mut room = MAX_PLAIN.checked_sub(size(&e))?;
    let mut end = 0;
    for (i, c) in whole.char_indices() {
        let n = match c {
            '"' | '\\' | '\n' | '\r' | '\t' | '\u{8}' | '\u{c}' => 2,
            c if (c as u32) < 0x20 => 6,
            c => c.len_utf8(),
        };
        if n > room {
            break;
        }
        room -= n;
        end = i + c.len_utf8();
    }
    with_notes(&mut e, &whole[..end], &notes);
    Some(e)
}

/// The room project's sous, through the app's own send and poll paths.
pub struct AppSous<'a> {
    pub bridge: &'a crate::bridge::KitchenBridge,
    pub threads: &'a crate::chat::Threads,
    pub project: String,
    /// The first word of each active ticket, kept while the ticket is active.
    pub tickets: std::sync::Mutex<TicketWords>,
    /// The tasks the beads snapshot just read, for the agents snapshot that follows it in
    /// `gather`; none when that read failed, and `agents` then reads them itself.
    pub read: std::sync::Mutex<Option<Vec<crate::beads::Bead>>>,
    /// The bridge again, for work started off the room's thread; without it that work runs in
    /// place.
    pub shared: Option<std::sync::Arc<crate::bridge::KitchenBridge>>,
}

impl AppSous<'_> {
    fn project(&self) -> Result<crate::store::Project, String> {
        self.bridge
            .store()
            .get_project(&self.project)
            .map_err(|e| e.to_string())
    }

    fn send_in_room(
        &self,
        cook: Option<&str>,
        text: &str,
        context: Option<&str>,
        author: &Author,
        message: Option<String>,
    ) -> Result<Event, Undelivered> {
        use crate::bridge::BridgeError;
        let report_failure = |detail: String| {
            eprintln!("yoke: room message failed: {detail}");
            "The owner's Yoke couldn't send this message. Try again.".to_string()
        };
        let p = (self.project()).map_err(|e| Undelivered::NotSent(report_failure(e)))?;
        // Naming the Concierge skips the front desk and goes to the lead.
        let intake = cook != Some("sous");
        let cook = cook.filter(|c| *c != "sous");
        let sent = self.threads.send_from_room(
            self.bridge,
            &p.id,
            &p,
            cook,
            text,
            context,
            author,
            intake,
            message,
        );
        sent.map_err(|error| match error {
            BridgeError::Refused(detail) => Undelivered::NotSent(detail),
            // These too come only before the message is queued: once `kitchen ticket` has run,
            // `queue_message` returns `Failed` only for kitchen's refusal to queue it, and
            // `Unreachable` only when ssh never got in to run it.
            e @ (BridgeError::NotDelivered(_)
            | BridgeError::Unreachable(_)
            | BridgeError::Invalid(_)
            | BridgeError::MissingTool(_)
            | BridgeError::Failed(_)) => Undelivered::NotSent(report_failure(e.to_string())),
            other => Undelivered::Unsure(report_failure(other.to_string())),
        })
    }
}

impl Sous for AppSous<'_> {
    fn send(
        &self,
        text: &str,
        context: Option<&str>,
        author: &Author,
        message: Option<String>,
    ) -> Result<Event, Undelivered> {
        self.send_in_room(None, text, context, author, message)
    }
    fn only_for_people(
        &self,
        cook: Option<&str>,
        text: &str,
        context: Option<&str>,
        author: &Author,
    ) -> bool {
        self.project().is_ok_and(|p| {
            (self.threads).only_for_people(self.bridge, &p, cook, text, context, author)
        })
    }
    fn post_to_people(
        &self,
        text: &str,
        context: Option<&str>,
        author: &Author,
        message: Option<String>,
    ) -> Result<Event, Undelivered> {
        let failed = |detail: String| {
            eprintln!("yoke: room message failed: {detail}");
            Undelivered::NotSent(NOT_SENT_SINCE.into())
        };
        let p = self.project().map_err(failed)?;
        (self.threads)
            .post_to_people(self.bridge, &p, text, context, author, message)
            .map_err(|e| failed(e.to_string()))
    }
    fn fate(&self, id: &str) -> Option<Fate> {
        self.threads.fate(&self.project, id)
    }
    fn sent_yet(&self, id: &str) -> Option<bool> {
        self.threads.sent_yet(&self.project, id)
    }
    fn send_operations(
        &self,
        text: &str,
        author: &Author,
        message: Option<String>,
    ) -> Result<Event, Undelivered> {
        self.send_in_room(Some("sous"), text, None, author, message)
    }
    fn project_name(&self) -> Option<String> {
        self.project().ok().map(|p| p.name)
    }
    fn front_desk(&self) -> Option<String> {
        self.bridge.front_desk(&self.project().ok()?)
    }
    fn without_agents(&self) -> bool {
        (self.project()).is_ok_and(|p| p.without_agents() && self.bridge.front_desk(&p).is_none())
    }
    fn send_to_people(
        &self,
        text: &str,
        context: Option<&str>,
        author: &Author,
        message: Option<String>,
    ) -> Result<Event, Undelivered> {
        if !self.without_agents() {
            return Err(Undelivered::NotSent(AGENTS_CAME.into()));
        }
        (self
            .threads
            .keep_for_people(self.bridge, &self.project, text, context, author, message))
        .map_err(|e| {
            eprintln!("yoke: room message failed: {e}");
            let why = "The owner's Yoke couldn't send this message. Try again.";
            Undelivered::NotSent(why.into())
        })
    }
    fn backend_of(&self, cook: &str) -> Option<String> {
        let p = self.project().ok()?;
        let name = if cook == "sous" {
            p.chief.as_str()
        } else {
            cook
        };
        let st = (self.bridge.status(&p))
            .map_err(|e| eprintln!("yoke: what runs {name}: {e}"))
            .ok()?;
        st.agents.into_iter().find(|a| a.name == name)?.backend
    }
    fn record_line(&self, line: &Event) -> Result<(), String> {
        (self.threads.record(&self.project, line)).map_err(|e| e.to_string())
    }
    fn has_agent(&self, cook: &str) -> Option<bool> {
        // A connected session is in a file here, not in the swarm's roster.
        let session =
            || crate::session_members::connected(self.bridge.store(), &self.project, cook);
        if cook == "sous" || session() {
            return Some(true);
        }
        let st = self.bridge.status(&self.project().ok()?);
        st.map(|st| st.agents.iter().any(|a| a.name == cook)).ok()
    }
    fn thread(&self) -> Result<Vec<Event>, String> {
        self.threads
            .poll(self.bridge, &self.project)
            .map(|p| p.events)
            .map_err(|e| e.to_string())
    }
    fn on_server(&self) -> bool {
        // bd is read-only from the start of a move that can still fail, so the server's own word is
        // needed too, which the chat's first pass there gets.
        self.project().is_ok_and(|p| {
            crate::bd_mirror::kept_here(&p)
                && crate::project_chat::synced(self.bridge.store().dir(), &p.id)
        })
    }
    fn beads(&self) -> Result<serde_json::Value, String> {
        *self.read.lock().unwrap_or_else(|e| e.into_inner()) = None;
        let project = self.project()?;
        let list = crate::beads::recent(self.bridge, &project, crate::beads::READ_TIMEOUT)
            .map(crate::ideas::without)
            .map_err(|e| e.to_string())?;
        *self.read.lock().unwrap_or_else(|e| e.into_inner()) = Some(list.clone());
        crate::beads::with_last_comments(list, |all, ids| {
            crate::beads::last_comments_in(self.bridge, &project, all, ids)
        })
        .map_err(|e| e.to_string())
    }
    fn asks(&self, tasks: &[String]) -> BTreeMap<String, Option<Vec<String>>> {
        let project = self.project();
        let read = |id: &String| {
            let project = project.as_ref().map_err(|e| e.clone())?;
            let said =
                crate::beads::comments(self.bridge, project, id).map_err(|e| e.to_string())?;
            Ok::<_, String>(asked_in(said.iter().map(|c| c.text.as_str())))
        };
        (tasks.iter())
            .map(|id| {
                let asks = read(id)
                    .map_err(|e| {
                        eprintln!("yoke: reading the comments of {id} for whom it concerns: {e}")
                    })
                    .ok();
                (id.clone(), asks)
            })
            .collect()
    }
    fn picks(&self) -> Option<Picks> {
        let host = self.bridge.host_author().name;
        Picks::read(self.bridge.store().dir(), &self.project, host)
            .map_err(|e| eprintln!("yoke: whom the room's beads concern: {e}"))
            .ok()
    }
    fn accountable(&self) -> Option<(String, BTreeMap<String, Entry>)> {
        let chosen = crate::accountable::saved(self.bridge.store().dir(), &self.project)
            .map_err(|e| eprintln!("yoke: room Accountable picks: {e}"))
            .ok()?;
        Some((self.host_name(), chosen))
    }
    fn host_name(&self) -> String {
        self.bridge.host_author().name
    }
    fn set_accountable(
        &self,
        bead: &str,
        name: &str,
        id: Option<&str>,
        by: &str,
        choices: &[Entry],
        expect: crate::accountable::Expect,
    ) -> Result<crate::accountable::Changed, String> {
        crate::accountable::set(
            self.bridge.store().dir(),
            &self.project,
            bead,
            name,
            id,
            by,
            choices,
            expect,
        )
        .map_err(|e| e.to_string())
    }
    fn send_to(
        &self,
        cook: &str,
        text: &str,
        context: Option<&str>,
        author: &Author,
        message: Option<String>,
    ) -> Result<Event, Undelivered> {
        if cook == "sous" {
            let why = "The project lead can't be asked by name here.";
            return Err(Undelivered::NotSent(why.into()));
        }
        self.send_in_room(Some(cook), text, context, author, message)
    }
    fn registry(&self) -> Option<crate::registry::Registry> {
        self.bridge
            .store()
            .registry(&self.project)
            .map_err(|e| eprintln!("yoke: reading the project registry: {e}"))
            .ok()
    }
    fn agents(&self, beads: &BTreeSet<String>) -> Result<serde_json::Value, String> {
        let p = self.project()?;
        // With its swarm not open the project has no agents running: guests are told that, since
        // sending nothing would leave them with an old list, or with none and no reason.
        let (mut st, closed) = match self.bridge.status(&p) {
            Ok(st) => (st, false),
            Err(e) if crate::kitchen_revive::not_open(&e).is_some() => (
                crate::bridge::KitchenStatus {
                    awaiting_release: None,
                    kitchen_id: String::new(),
                    agents: Vec::new(),
                },
                true,
            ),
            Err(e) => return Err(e.to_string()),
        };
        // Guests see whose agent each one is: the host's record, never a guest's say.
        crate::owners::stamp(self.bridge.store(), &p.id, &mut st, || {
            crate::owners::current(self.bridge)
        })
        .map_err(|e| e.to_string())?;
        // The tickets stay the host's; only the task a ticket names leaves, by its id.
        let active: Vec<&str> = st
            .agents
            .iter()
            .filter_map(|a| a.active.as_deref())
            .collect();
        let mut words = self.tickets.lock().unwrap_or_else(|e| e.into_inner());
        words.refresh(&active, || {
            // With no Board to name a task from, there's nothing to read the tickets for.
            if beads.is_empty() {
                return Err(());
            }
            crate::agents::brief(self.bridge, &p)
                .map(|b| b.tickets)
                .map_err(|e| eprintln!("yoke: room agents' tickets: {e}"))
        });
        let tasks = task_beads(&st.agents, &words, beads);
        drop(words);
        let signed_in = crate::auth::person().ok().flatten();
        let host = shared_host(signed_in, &self.bridge.host_author().name);
        let jobs = self.jobs();
        let read = self.read.lock().unwrap_or_else(|e| e.into_inner()).take();
        // Whether each job's rules hold, worked out here so members see the host's view of them.
        let status = jobs.as_ref().filter(|_| !closed).and_then(|_| {
            let agents = st.agents.clone();
            crate::rule_check::read_with(self.bridge, &p, read, || {
                crate::rule_check::roles_of(self.bridge, &p, agents)
            })
            .map_err(|e| eprintln!("yoke: room job status: {e}"))
            .ok()
        });
        let mut v = shared_agents(st, &p.chief, &tasks, &host);
        if let (true, Some(o)) = (self.without_agents(), v.as_object_mut()) {
            o.insert("without_agents".into(), true.into());
        }
        if let (Some(jobs), Some(o)) = (jobs, v.as_object_mut()) {
            o.insert("jobs".into(), serde_json::json!(jobs));
            o.insert("job_status".into(), serde_json::json!(status));
        }
        if closed {
            v["closed"] = true.into();
        }
        Ok(v)
    }
    fn project_links(
        &self,
        ask: &OwnerAsk,
        member: &str,
        name: &str,
    ) -> Result<serde_json::Value, String> {
        let roster = |project: &str| {
            let file = path(self.bridge.store().dir(), project);
            let room: Option<Room> = crate::store::read_json(&file).map_err(|e| e.to_string())?;
            crate::relay::Api::new(&room.ok_or("it isn't shared")?).list()
        };
        crate::project_links::ProjectLinks::new(self.bridge)
            .asked(&self.project, ask, (member, name), roster)
            .map_err(|e| e.to_string())
    }
    fn jobs(&self) -> Option<crate::jobs::View> {
        crate::jobs::shared(self.bridge.store().dir(), &self.project)
            .map_err(|e| eprintln!("yoke: room jobs: {e}"))
            .ok()
            .flatten()
    }
    fn set_job(
        &self,
        job: &str,
        after: Option<crate::jobs::Job>,
        by: &str,
        expect: usize,
    ) -> Result<crate::jobs::View, String> {
        let dir = self.bridge.store().dir();
        match after {
            Some(a) => crate::jobs::set(dir, &self.project, job, a, by, expect),
            None => crate::jobs::undo(dir, &self.project, job, by, expect),
        }
        .map_err(|e| e.to_string())
    }
    fn steer(
        &self,
        cook: &str,
        text: &str,
        author: &Author,
        message: Option<String>,
    ) -> Result<Event, Undelivered> {
        let p = self.project().map_err(Undelivered::NotSent)?;
        use crate::bridge::BridgeError::{Invalid, NotDelivered, Refused};
        self.threads
            .steer_cook_as(self.bridge, &p.id, &p, cook, text, author, message)
            .map_err(|e| match e {
                // Written for a person: the guest reads it as is, so steer_cook_as's Invalid and
                // Refused texts name only the project's agents, never the host's machines.
                // They come only before a key is typed.
                Invalid(d) | Refused(d) => Undelivered::NotSent(d),
                // The rest can name the host's machines and commands.
                other => {
                    eprintln!("yoke: an Owner's steer to {cook} failed: {other}");
                    let why =
                        format!("The owner's Yoke couldn't reach {cook} right now; try again");
                    match other {
                        NotDelivered(_) => Undelivered::NotSent(why),
                        _ => Undelivered::Unsure(why),
                    }
                }
            })
    }
    fn cancel(&self, message: &str, member: &str) -> Result<(), String> {
        let p = self.project()?;
        use crate::bridge::BridgeError::Invalid;
        self.threads
            .cancel_by(self.bridge, &p.id, message, member)
            .map_err(|e| match e {
                // cancel_by's Invalid texts say only what is wrong with the message.
                Invalid(d) => d,
                other => {
                    eprintln!("yoke: a member's cancel failed: {other}");
                    "The project owner's Yoke couldn't cancel it right now; try again".into()
                }
            })
    }
    fn merge_queue(
        &self,
        act: crate::merge_queue::Act,
        by: &crate::merge_queue::Asker,
    ) -> Result<crate::merge_queue::View, String> {
        let bridge = (self.shared.as_ref())
            .ok_or("This project's Yoke can't show its merge queue right now")?;
        let project = self.project().map_err(|e| {
            eprintln!("yoke: the merge queue's project: {e}");
            "This project's Yoke can't show its merge queue right now".to_string()
        })?;
        crate::deploy::merge_queue(bridge, &project, act, by)
    }
    fn hire_then(&self, name: &str, backend: &str, permit: HirePermit, done: HireDone) {
        let Some(bridge) = self.shared.clone() else {
            return done(hire_on(self.bridge, &self.project, name, backend, permit));
        };
        let (project, name, backend) =
            (self.project.clone(), name.to_string(), backend.to_string());
        crate::stop::spawn("owner-hire", move || {
            done(hire_on(&bridge, &project, &name, &backend, permit))
        });
    }
    fn room_then(&self, done: RoomDone) {
        let (shared, project) = (self.shared.clone(), self.project.clone());
        let Some(bridge) = shared else {
            return done(has_room(self.bridge, &project));
        };
        crate::stop::spawn("owner-hire-room", move || done(has_room(&bridge, &project)));
    }
    fn pictures_then(
        &self,
        have: BTreeMap<String, String>,
        only: BTreeSet<String>,
        done: PicturesDone,
    ) {
        let Some(bridge) = self.shared.clone() else {
            return done(pictures_on(self.bridge, &self.project, &have, &only));
        };
        let project = self.project.clone();
        crate::stop::spawn("owner-pictures", move || {
            done(pictures_on(&bridge, &project, &have, &only))
        });
    }
}

/// The agents' latest pictures for an Owner. An error can name the host's machines, so it stays
/// here.
fn pictures_on(
    bridge: &crate::bridge::KitchenBridge,
    project: &str,
    have: &BTreeMap<String, String>,
    only: &BTreeSet<String>,
) -> Result<Vec<crate::progress_pictures::Picture>, String> {
    (bridge.store().get_project(project).map_err(Into::into))
        .and_then(|p| crate::progress_pictures::latest(bridge, &p, have, Some(only)))
        .map_err(|e: crate::bridge::BridgeError| {
            eprintln!("yoke: reading the agents' pictures for an Owner: {e}");
            crate::library_room::PICTURES_UNREADY.into()
        })
}

/// Whether nothing is stopped in the app's folder `dir`.
fn running_in(dir: &Path) -> bool {
    matches!(std::fs::metadata(dir.join(crate::stop::FILE)), Err(e) if e.kind() == io::ErrorKind::NotFound)
}

/// Whether the Mac that runs `project`'s agents has room for one more.
fn has_room(bridge: &crate::bridge::KitchenBridge, project: &str) -> Result<(), String> {
    let p = bridge
        .store()
        .get_project(project)
        .map_err(|e| e.to_string())?;
    crate::autoscale::room_for_another(bridge, &p.kitchen.host)
}

/// An Owner's new agent, started as `Sous::hire` says once the Mac that runs the project's swarm
/// has room for it by the budget automatic staffing keeps.
fn hire_on(
    bridge: &crate::bridge::KitchenBridge,
    project: &str,
    name: &str,
    backend: &str,
    permit: HirePermit,
) -> Result<(), String> {
    let couldnt = || {
        format!("The owner's Mac couldn't start {name} right now. The owner can see why in Add agents there.")
    };
    let p = bridge.store().get_project(project).map_err(|e| {
        eprintln!("yoke: an Owner's new agent {name}: reading the project: {e}");
        couldnt()
    })?;
    let turn = hires::Turn::wait(permit.0)?;
    crate::autoscale::room_for_another(bridge, &p.kitchen.host)?;
    let store = bridge.store();
    // The project's last model and effort for this runtime, as the host's Add agents picks.
    let profile = crate::agent_models::offer(store, &p.id, backend)
        .and_then(|o| crate::agent_models::profile(backend, &o.saved))
        .unwrap_or_default();
    // The room checked the name and runtime; what's left can name the host's machines.
    let refused = std::cell::RefCell::new(None);
    let add = || {
        turn.add(store.dir()).map_err(|why| {
            refused.replace(Some(why.clone()));
            crate::bridge::BridgeError::Refused(why)
        })
    };
    let to = (name, p.folder.as_str(), backend, None);
    let hire = crate::agents::hire_if(bridge, &p, to, &profile, &add).map_err(|e| {
        eprintln!("yoke: an Owner's new agent {name} failed: {e}");
        refused.take().unwrap_or_else(couldnt)
    })?;
    match hire {
        crate::agents::Hire::Hired => {}
        crate::agents::Hire::Problem { message, .. } => {
            return Err(if message.contains(" isn't signed in on ") {
                let kind = kind_name(backend);
                format!("{kind} isn't signed in on the owner's Mac, so {name} couldn't start")
            } else if message == crate::agents::name_taken_text(name) {
                message
            } else {
                // Written for the host at their Mac ("this Mac", its commands): kept there.
                eprintln!("yoke: an Owner's new agent {name} wasn't started: {message}");
                couldnt()
            });
        }
    }
    // Whose agent it is: the host's, whose Mac and login it runs on. Started either way.
    if let Err(e) = crate::owners::hired(store, &p.id, name, crate::owners::current(bridge)) {
        eprintln!("yoke: couldn't record {name}'s owner: {e}");
    }
    if let Err(e) = crate::hired_on::hired(store, &p.id, name, None) {
        eprintln!("yoke: couldn't record {name}'s account: {e}");
    }
    Ok(())
}

/// Each active ticket's first word, read from kitchen's brief once per ticket: a busy
/// room asks again only while an active ticket's word isn't known (a new ticket, or one
/// the brief didn't list yet), and a failed or partial read keeps the words already known.
/// A ticket keeps its word while it stays active.
#[derive(Default)]
pub struct TicketWords(BTreeMap<String, String>);

impl TicketWords {
    /// What each agent's active ticket starts with, when known.
    pub(crate) fn of(&self, agents: &[crate::bridge::AgentState]) -> BTreeMap<String, String> {
        let word = |a: &crate::bridge::AgentState| self.0.get(a.active.as_deref()?).cloned();
        (agents.iter())
            .filter_map(|a| Some((a.name.clone(), word(a)?)))
            .collect()
    }

    pub(crate) fn refresh<E>(
        &mut self,
        active: &[&str],
        read: impl FnOnce() -> Result<BTreeMap<String, String>, E>,
    ) {
        self.0.retain(|t, _| active.contains(&t.as_str()));
        if active.iter().all(|t| self.0.contains_key(*t)) {
            return;
        }
        let Ok(tickets) = read() else { return };
        for t in active {
            if let (false, Some(line)) = (self.0.contains_key(*t), tickets.get(*t)) {
                self.0.insert((*t).to_string(), first_word(line));
            }
        }
    }
}

/// The ids in a beads list.
fn bead_ids(list: &serde_json::Value) -> BTreeSet<String> {
    list.as_array()
        .into_iter()
        .flatten()
        .filter_map(|b| b["id"].as_str().map(str::to_string))
        .collect()
}

/// The id-like word a ticket starts with ("yoke-131: Build it" gives yoke-131). The UI's
/// `leadingBead` (agentLogic.ts) reads the host's own panel the same way.
fn first_word(ticket: &str) -> String {
    let word: String = ticket
        .trim_start()
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        .collect();
    word.trim_end_matches('.').to_string()
}

/// Agent name to the bead its active ticket starts with, when that is one of `beads`.
fn task_beads(
    agents: &[crate::bridge::AgentState],
    words: &TicketWords,
    beads: &BTreeSet<String>,
) -> BTreeMap<String, String> {
    agents
        .iter()
        .filter_map(|a| {
            let word = words.0.get(a.active.as_deref()?)?;
            beads.contains(word).then(|| (a.name.clone(), word.clone()))
        })
        .collect()
}

/// The agents snapshot guests see. It holds nothing that changes while an
/// agent just keeps working, so an unchanged board sends no new frame and the
/// relay's backlog stays room for the thread.
/// Being away longer than the backlog (500 frames or 24 h) still loses what scrolled out.
/// `chief` is what the host calls the project's Concierge ("" for the default name).
/// `tasks`: the bead each agent's ticket names, shown to guests as `task`.
/// `host`: whose messages the host's are, to guests.
fn shared_agents(
    mut st: crate::bridge::KitchenStatus,
    chief: &str,
    tasks: &BTreeMap<String, String>,
    host: &SharedHost,
) -> serde_json::Value {
    st.agents.iter_mut().for_each(|a| {
        a.active_seconds = None;
        // Only the host uses the account id to hide its own local attribution.
        if let Some(owner) = &mut a.owner {
            // A host with no name was recorded as owner by their email, which is theirs alone.
            if holds_address(&owner.name) {
                let theirs = owner.user_id.is_some() && owner.user_id == host.user;
                owner.name = if theirs {
                    host.name.clone()
                } else {
                    NO_NAME.into()
                };
            }
            owner.user_id = None;
        }
    });
    let mut v = serde_json::to_value(st).unwrap_or_default();
    if let Some(list) = v["agents"].as_array_mut() {
        for a in list {
            let task = a["name"].as_str().and_then(|n| tasks.get(n)).cloned();
            if let (Some(task), Some(o)) = (task, a.as_object_mut()) {
                o.insert("task".into(), task.into());
            }
        }
    }
    if let Some(o) = v.as_object_mut() {
        o.insert("chief".into(), chief.trim().into());
        o.insert("host".into(), serde_json::json!(host));
    }
    v
}

/// The host as guests see them, sent with the agents.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SharedHost {
    pub name: String,
    /// Where their photo is, when they have one.
    #[serde(default)]
    pub photo: Option<String>,
    /// Their account id, which stays on the host's Mac: never sent, so a guest's copy has none
    /// and only the host's can match an agent's owner to them.
    #[serde(skip)]
    pub user: Option<String>,
}

/// The most the Viewers' names take of the frame they share with the tasks: about 200 of them.
const VIEWERS_BYTES: usize = 16_000;

/// What guests are told for a person whose only name is an email address.
const NO_NAME: &str = "Someone with no name";

/// What lets `h` through when it is only for the project's people: there are no agents, and it
/// asks for none, as a Send to agents or a new agent does.
fn for_people(h: &Held, sous: &dyn Sous) -> Option<Approval> {
    let asks_none = h.cook.is_none() && h.canvas.is_none() && h.hire.is_none();
    (asks_none && sous.without_agents()).then(|| Approval::Rule {
        by: sous.host_name(),
        rule: FOR_PEOPLE.into(),
    })
}

/// The agent a request from someone else is counted against: the one it names, else whoever
/// `send` goes to (the Front desk agent, or the Concierge). A Send to agents goes to the
/// Concierge.
fn cap_cook(h: &Held, sous: &dyn Sous) -> String {
    match (&h.canvas, &h.cook) {
        (None, Some(c)) => c.clone(),
        (None, None) => sous.front_desk().unwrap_or_else(|| "sous".into()),
        (Some(_), _) => "sous".into(),
    }
}

/// What the reason a request to `cook` waits calls that agent.
fn cap_agent(cook: &str) -> &str {
    match cook {
        "sous" => "The Concierge",
        _ => cook,
    }
}

/// What stops an invited person's message before approval and the cap (`HostRoom::gate`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Shut {
    /// Their leaving can't be checked.
    Unchecked,
    /// Not admitted, or not on the member list.
    Waiting,
    Viewer,
    Moved,
    ChannelsUnread,
    /// Gone, or closed to them.
    ChannelGone,
    /// It doesn't hold the agent asked.
    ChannelAgents,
    /// Written while it was private, for people not known or without them.
    WrittenPrivate,
}

impl Shut {
    /// What their sender is told. The two that wait are answered with an `Ack` of their own.
    fn words(self) -> &'static str {
        match self {
            Shut::Unchecked | Shut::Waiting => "",
            Shut::Viewer => VIEWER_ONLY,
            Shut::Moved => CHAT_MOVED,
            Shut::ChannelsUnread => CHANNELS_UNREAD,
            Shut::ChannelGone => CHANNEL_GONE,
            Shut::ChannelAgents => CHANNEL_AGENTS,
            Shut::WrittenPrivate => WRITTEN_PRIVATE,
        }
    }
}

/// A request counted against `cook`'s requests from other people on `day`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Spent {
    cook: String,
    /// Its sender's, when that role's own count was raised too.
    role: Option<RoomRole>,
    day: String,
}

/// Whether `name` holds an email address, which goes to no one the host shares a project with.
pub(crate) fn holds_address(name: &str) -> bool {
    name.split_whitespace().any(|w| {
        let parts: Vec<&str> = w.split('@').collect();
        parts
            .windows(2)
            .any(|p| !p[0].is_empty() && !p[1].is_empty())
    })
}

/// The name and photo in the host's profile while they are signed in, else the name of the Mac's
/// account (`mac`). What Yoke records stays under the Mac's: tasks and picks are matched by it.
pub(crate) fn shared_host(signed_in: Option<crate::auth::Person>, mac: &str) -> SharedHost {
    let (name, photo, user) = signed_in
        .map(|p| (crate::chat::display_name(&p.name), p.photo, Some(p.user_id)))
        .unwrap_or_default();
    let name = if name.is_empty() || holds_address(&name) {
        mac.into()
    } else {
        name
    };
    SharedHost { name, photo, user }
}

/// How an Owner's agent's kind (`OWNER_RUNTIMES`) reads.
fn kind_name(runtime: &str) -> &'static str {
    match runtime {
        "codex" => "Codex",
        "gemini" => "Gemini",
        "antigravity" => "Antigravity",
        "grok" => "Grok",
        _ => "Claude Code",
    }
}

/// Messages this member cannot read, also withheld when their thread's name is shared. `written` has
/// been `through` the thread.
fn hidden_messages(
    view: &crate::channels::View,
    written: &crate::channels::Written,
    events: &[Event],
    member: &str,
) -> BTreeSet<String> {
    let closed = |id: &String| (view.channels.iter()).any(|c| &c.id == id && !c.open_to(member));
    let placed = (view.placed.iter()).filter(|(_, channel)| closed(channel));
    let mut hidden: BTreeSet<String> = placed.map(|(message, _)| message.clone()).collect();
    let private = (events.iter().enumerate())
        .filter(|(at, e)| {
            crate::channels::private_at(view, written, *at, e)
                .is_some_and(|s| !s.readers().contains(member))
        })
        .filter_map(|(_, e)| crate::channels::message_of(e));
    hidden.extend(private.map(String::from));
    hidden.extend(crate::chat::deleted_messages(events));
    hidden
}

/// Which of the threads `named` hang from a message among `events`, those since sharing began, that
/// the room is sent. A reply or a cancel there of an older message doesn't count, nor does Yoke's
/// note that a message may not have arrived, or a post that answers a message: its thread is that message's.
fn sent_threads<T>(events: &[Event], named: &BTreeMap<String, T>) -> BTreeSet<String> {
    (events.iter())
        .filter(|e| match e {
            Event::Sent { .. } | Event::Steered { .. } => true,
            Event::Posted { file, answers, .. } => {
                answers.is_none() && !crate::chat::is_unconfirmed_file(file)
            }
            Event::Bot { role, .. } => role == "me",
            _ => false,
        })
        .filter_map(|e| Some((crate::channels::message_of(e)?, e)))
        .filter(|(id, e)| {
            named.contains_key(*id)
                && !crate::chat::stays_on_this_mac(e)
                && fit_event((*e).clone()).is_some()
        })
        .map(|(id, _)| id.to_string())
        .collect()
}

/// A new room's key and record. `shown`: the thread's length now; what was
/// said before the room opened stays the host's.
pub fn new_room(project: &str, relay: &str, room: &str, org: &str, shown: usize) -> Room {
    Room {
        project: project.into(),
        relay: relay.trim_end_matches('/').into(),
        room: room.into(),
        org: org.into(),
        key: RoomKey::random().encode(),
        item_shares_only: false,
        auto_approve: false,
        last_seq: 0,
        members: Vec::new(),
        added: Vec::new(),
        member_names: BTreeMap::new(),
        came: BTreeMap::new(),
        held: Vec::new(),
        owner_agents: Vec::new(),
        removed_agents: Vec::new(),
        host_replies: Vec::new(),
        left_domain: Vec::new(),
        revoked: Vec::new(),
        returned: Vec::new(),
        recorded: Vec::new(),
        invites: Vec::new(),
        links: Vec::new(),
        done: Vec::new(),
        going: Vec::new(),
        shown,
        heard: Vec::new(),
        snapshots: BTreeMap::new(),
        snapshots_to: BTreeMap::new(),
        changes: Changes::default(),
        asking: Vec::new(),
        revoked_links: Vec::new(),
        invited_by: BTreeMap::new(),
        key_tokens: BTreeMap::new(),
        key_asks: BTreeMap::new(),
        join_invites: BTreeMap::new(),
        emailed_invites: BTreeMap::new(),
        keys: Vec::new(),
        announcement: None,
        epoch_told: BTreeMap::new(),
        chains: None,
        key_change: None,
        // A room made today still hands out its first key in role links (`#k=`), so it is
        // migrated like any other once key changes start.
        migrated: false,
        key_missed: Vec::new(),
        unsent_additions: Vec::new(),
        rekey: false,
        taken_out: Vec::new(),
        listed: Vec::new(),
        missing: Vec::new(),
        outs_read: Vec::new(),
        retire_links: Vec::new(),
        moved_from: None,
        name_sent: None,
        channel_keys: BTreeMap::new(),
        missed: BTreeMap::new(),
        channel_told: BTreeMap::new(),
        channel_readers: BTreeSet::new(),
        ask_refusers: BTreeSet::new(),
        asked: Vec::new(),
        placed_before: Some(BTreeMap::new()),
        shared_from: Some(shown),
    }
}

/// A single-use invite link. It carries no room key, so whoever reads it on the way (a mail
/// provider, say) can't read the room: the guest's Yoke asks for the key with a one-time key
/// pair, proving it holds the link's `token` (`&w=`), and the host's app wraps the key to it when
/// the host admits them (`keywrap`).
pub fn invite_link(room: &Room, secret: &str, token: &str) -> String {
    format!("{}&w={token}", link(room, secret, None))
}

/// A reusable secret link, which lets its holder in at once: the room key rides in it, since
/// no Admit stands between the relay, which knows the secret, and the key.
pub fn secret_link(room: &Room, secret: &str) -> String {
    link(room, secret, Some(&room.key))
}

/// The key and invite secret ride in the fragment, which never reaches a server. A room on
/// Yoke's staging relay gets a link on yoke.is, whose join page is the same, with `&relay=`
/// naming the relay the room is on so the guest's Yoke goes there.
fn link(room: &Room, secret: &str, key: Option<&str>) -> String {
    let relay = room.relay.trim_end_matches('/');
    let key = key.map(|k| format!("k={k}&")).unwrap_or_default();
    if relay.eq_ignore_ascii_case(crate::relay::STAGING_RELAY) {
        return format!(
            "{}/join/{}#{key}i={secret}&relay={}",
            crate::relay::PRODUCTION_RELAY,
            room.room,
            crate::relay::STAGING_RELAY
        );
    }
    format!("{relay}/join/{}#{key}i={secret}", room.room)
}

/// An invite link that opens the guest's board on `bead`'s card, when given (`&b=`), and
/// on that card's `canvas`, when given too (`&c=`).
pub fn invite_link_on(
    link: String,
    bead: Option<&str>,
    canvas: Option<&str>,
) -> Result<String, String> {
    match (bead, canvas) {
        (Some(b), Some(c)) => {
            crate::canvas::canvas_path(b, c).map_err(|e| e.to_string())?;
            Ok(format!("{link}&b={b}&c={c}"))
        }
        (Some(b), None) => {
            crate::beads::check_bead_id(b).map_err(|e| e.to_string())?;
            Ok(format!("{link}&b={b}"))
        }
        (None, _) => Ok(link),
    }
}

/// The secret links a guest is answered with: a Team lead's `lead` answer leaves out Owner links,
/// whose secret would make anyone who opens one an Owner.
fn shown_to(lead: bool, mut links: Vec<LinkView>) -> Vec<LinkView> {
    if lead {
        links.retain(|l| l.role != RoomRole::Owner);
    }
    links
}

/// A display hint for the join page. Admission still uses the relay's stored role.
pub fn invite_link_role(link: String, role: RoomRole) -> String {
    format!("{link}&r={}", role.code())
}

/// Put the project and offered role in the invite path. Keep the older fragment hints on legacy paths.
pub fn invite_link_named(link: String, project: &str) -> String {
    let name = crate::chat::display_name(project);
    if name.is_empty() {
        return link;
    }
    let Some((head, fragment)) = link.split_once('#') else {
        return link;
    };
    let role = fragment
        .split('&')
        .find_map(|field| field.strip_prefix("r="));
    let (base, room, role) = match (head.rsplit_once("/join/"), role) {
        (Some((base, room)), Some(role))
            if RoomRole::parse(role).is_some()
                && room.len() == 32
                && room.bytes().all(|byte| byte.is_ascii_hexdigit()) =>
        {
            (base, room, role)
        }
        _ => return format!("{link}&n={}", crate::control::percent_encode(&name)),
    };
    let role = if role == "collaborator" {
        "editor"
    } else {
        role
    };
    let slug = name
        .to_lowercase()
        .split(|ch: char| !ch.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join("-")
        .chars()
        .take(40)
        .collect::<String>();
    let slug = slug.trim_end_matches('-');
    let slug = if slug.is_empty() { "project" } else { slug };
    let slug = crate::control::percent_encode(slug);
    let fragment = fragment
        .split('&')
        .filter(|field| match field.split_once('=') {
            Some(("r" | "n", _)) => false,
            Some(("relay", relay)) => !relay.trim_end_matches('/').eq_ignore_ascii_case(base),
            _ => true,
        })
        .collect::<Vec<_>>()
        .join("&");
    format!("{base}/join/{slug}/{role}/{room}#{fragment}")
}

/// A guest's message body, as the guest app seals it (and tests forge it).
pub fn guest_body(key: &RoomKey, room: &str, id: &str, body: &serde_json::Value) -> String {
    assert!(valid_id(id));
    key.seal(Sender::Guest, "send", room, id, body.to_string().as_bytes())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::chat::Role;
    use std::cell::RefCell;

    #[test]
    fn a_team_lead_reads_as_lead_and_ranks_between_collaborator_and_owner() {
        let lead: RoomRole = serde_json::from_str(r#""lead""#).unwrap();
        assert_eq!(lead, RoomRole::Lead);
        assert_eq!(serde_json::to_string(&lead).unwrap(), r#""lead""#);
        assert_eq!(RoomRole::parse("lead"), Some(RoomRole::Lead));
        assert_eq!(lead.label(), "Team lead");
        assert!(
            RoomRole::Collaborator.rank() < lead.rank() && lead.rank() < RoomRole::Owner.rank()
        );
    }

    fn let_in_as(member: &str, role: RoomRole) -> FakeMembers {
        FakeMembers(vec![Member {
            id: member.into(),
            name: member.into(),
            admitted: true,
            role,
            ..Default::default()
        }])
    }

    /// `project`'s room in `dir`, open, its one member an Owner the host let in.
    pub(crate) fn room_of_an_owner(dir: &Path, project: &str, member: &str) -> HostRoom {
        let mut room = new_room(project, "https://relay.invalid", "r1", "org", 0);
        let members = let_in_as(member, RoomRole::Owner);
        room.members = members.0.clone();
        let mut h = HostRoom::new(dir, room).unwrap();
        h.refresh(&members).unwrap();
        h
    }

    pub(crate) fn make_collaborator(h: &mut HostRoom, member: &str) {
        h.refresh(&let_in_as(member, RoomRole::Collaborator))
            .unwrap();
    }

    #[test]
    fn an_owner_counts_only_while_the_saved_record_is_known_to_be_current() {
        let d = tempfile::tempdir().unwrap();
        let member = |id: &str, role| Member {
            id: id.into(),
            name: id.into(),
            admitted: true,
            role,
            ..Default::default()
        };
        let mut room = new_room("P", "https://relay.invalid", "r1", "org", 0);
        room.members = vec![
            member("ana", RoomRole::Owner),
            member("ben", RoomRole::Owner),
        ];
        let mut h = HostRoom::new(d.path(), room).unwrap();
        let is = |who: &str| is_admitted_owner(d.path(), "P", who);
        assert!(!is("ana"), "the relay's list not read yet");
        let both = FakeMembers(h.room.members.clone());
        h.refresh(&both).unwrap();
        assert!(is("ana") && is("ben") && !is("cal"));

        // Ben's removal can't be saved: the file still has him, and nobody counts until it can.
        let blocked = path(d.path(), "P").with_extension("tmp");
        std::fs::create_dir(&blocked).unwrap();
        h.revoke("ben", &both).unwrap();
        assert!(!is("ben") && !is("ana"));
        let old = std::fs::read(path(d.path(), "P")).unwrap();
        std::fs::remove_dir(&blocked).unwrap();
        h.persist();
        assert!(is("ana") && !is("ben"));

        // Yoke restarts with the old file: no one before the relay's list, nor Ben after it.
        std::fs::write(path(d.path(), "P"), old).unwrap();
        owners(|o| o.remove(&path(d.path(), "P")));
        let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert!(h.let_in("ben") && !is("ben") && !is("ana"));
        let ana = FakeMembers(vec![member("ana", RoomRole::Owner)]);
        h.refresh(&ana).unwrap();
        assert!(is("ana") && !is("ben"));
        h.merge(vec![member("ana", RoomRole::Collaborator)]);
        assert!(!is("ana"));
        // An Owner again: they wait for Admit first.
        h.merge(ana.0.clone());
        assert!(!is("ana"));
        h.admit("ana", &FakeSous::default(), &ana).1.unwrap();
        assert!(is("ana"));

        // The connection drops: a leave could be missed until the list is read on the next one.
        h.lost_track();
        h.persist();
        assert!(!is("ana"));
        h.refresh(&ana).unwrap();
        assert!(is("ana"));
        // The Mac slept: the relay's word is too old until it answers a later ping, and a save
        // meanwhile doesn't renew it.
        let now = crate::yoked::work::clock();
        h.confirm(now.saturating_sub(OWNERS_FOR_MS + 1_000));
        assert!(!is("ana"));
        h.persist();
        assert!(!is("ana") && admitted_owners(d.path(), "P").is_empty());
        h.confirm(now);
        assert!(is("ana"));
        h.lost_track();
        h.refresh(&ana).unwrap();
        assert!(is("ana"));
        h.on_frame(
            relay_frame(r#"{"v":1,"seq":9,"from":"relay","type":"hello"}"#),
            &FakeSous::default(),
            &ana,
        );
        assert!(!is("ana"), "a new connection, its list not read yet");
        h.refresh(&ana).unwrap();
        h.cut_off();
        h.persist();
        assert!(!is("ana"), "the host is out of the organization");
        h.cut_off = false;
        h.refresh(&ana).unwrap();
        assert!(is("ana"));
        h.close().unwrap();
        assert!(!is("ana"));
    }

    #[test]
    fn room_beads_leave_out_why_a_task_was_closed() {
        let list = serde_json::json!([
            {"id": "a-1", "title": "Ship it", "status": "closed", "close_reason": "Merged in #12"},
            {"id": "a-2", "title": "Open one", "status": "open"},
        ]);
        let fitted = fit_beads(&list);
        assert_eq!(fitted["beads"].as_array().unwrap().len(), 2);
        assert!(!fitted.to_string().contains("close_reason"));
        assert!(!fitted.to_string().contains("Merged in #12"));
    }

    /// A guest's Board counts claimable tasks and shows each one's place in line as the host's
    /// does, so it needs the date a task is deferred to.
    #[test]
    fn room_beads_keep_when_a_task_is_deferred_to() {
        let list = serde_json::json!([
            {"id": "a-1", "title": "Later", "status": "open", "defer_until": "2026-12-19T00:00:00Z"},
        ]);
        let fitted = fit_beads(&list);
        assert_eq!(fitted["beads"].as_array().unwrap().len(), 1);
        assert_eq!(fitted["beads"][0]["defer_until"], "2026-12-19T00:00:00Z");
    }

    #[derive(Default)]
    pub(crate) struct FakeSous {
        pub sent: RefCell<Vec<(String, Author)>>,
        /// The context each `send` got, in order.
        pub contexts: RefCell<Vec<Option<String>>>,
        /// What `send_to` got: the agent, the text and who sent it.
        pub to_cook: RefCell<Vec<(String, String, Author)>>,
        pub events: RefCell<Vec<Event>>,
        pub beads: RefCell<serde_json::Value>,
        /// Set: what the host does while `beads` is read.
        pub meanwhile: RefCell<Option<Box<dyn Fn()>>>,
        /// Set: the host's name, in place of "Dan".
        pub host: RefCell<Option<String>>,
        /// Set: `send` fails with this.
        pub fail: RefCell<Option<String>>,
        /// Set: what happens as `send_to` sends.
        pub sending: RefCell<Option<Box<dyn Fn()>>>,
        /// Set: Yoke quits inside `send`, with the message in the thread (true) or before it is.
        pub quits: std::cell::Cell<Option<bool>>,
        /// What is in the thread couldn't be sent after a restart.
        pub refused: std::cell::Cell<bool>,
        /// What is in the thread is saved there and hasn't gone.
        pub saved: std::cell::Cell<bool>,
        /// What is in the thread was cancelled before it went.
        pub cancelled_unsent: std::cell::Cell<bool>,
        /// The id each `send` was given, in the thread by now.
        pub ids: RefCell<Vec<String>>,
        /// Each steer: its cook, text and author.
        pub steered: RefCell<Vec<(String, String, Author)>>,
        /// Each cancel: the message and the member who asked.
        pub cancelled: RefCell<Vec<(String, String)>>,
        /// Each new agent: its name and runtime.
        pub hired: RefCell<Vec<(String, String)>>,
        /// Set: new agents' starts are held here, unfinished, for the test to finish.
        pub later: RefCell<Option<Vec<HireDone>>>,
        /// Set: why the Mac takes no other agent; and how often it was looked at.
        pub full: std::cell::Cell<Option<&'static str>>,
        pub looks: std::cell::Cell<usize>,
        /// Each read of the agents' pictures, unfinished, for the test to finish.
        pub pictures: RefCell<Vec<PicturesDone>>,
        /// Set: the folder Accountable picks and Informed lists are kept in, for the host named "Dan".
        pub picks: RefCell<Option<std::path::PathBuf>>,
        /// Set: the folder Accountable picks are kept in, for the host named "Dan".
        pub accountable: RefCell<Option<std::path::PathBuf>>,
        /// Set: the folder the project's jobs are kept in.
        pub jobs: RefCell<Option<std::path::PathBuf>>,
        /// Each task's comments.
        pub comments: RefCell<BTreeMap<String, Vec<String>>>,
        /// The tasks each `asks` read the comments of.
        pub asked: RefCell<Vec<Vec<String>>>,
        /// How long reading one task's comments takes.
        pub read_takes: std::cell::Cell<std::time::Duration>,
        /// Set: the project's name.
        pub name: RefCell<Option<String>>,
        /// The project moved to its server.
        pub moved: std::cell::Cell<bool>,
        /// How many more times `on_server` says no before the move finishes.
        pub moves_after: std::cell::Cell<Option<u32>>,
        /// How many more times `on_server` says yes before it says no again.
        pub moved_for: std::cell::Cell<Option<u32>>,
        /// Set: the host's local day, in place of 2026-12-20.
        pub day: RefCell<Option<String>>,
        /// What runs each agent; one not here isn't known.
        pub backends: RefCell<BTreeMap<String, String>>,
        /// Set: the project's agents, besides its Concierge.
        pub roster: RefCell<Option<Vec<String>>>,
        /// How many times what runs an agent was read.
        pub backend_reads: std::cell::Cell<usize>,
        /// What was asked of the merge queue, with the asker's name and member id.
        #[allow(clippy::type_complexity)]
        pub queue_acts: RefCell<Vec<(crate::merge_queue::Act, Option<(String, String)>)>>,
        /// How many more times the project is said to have no agents.
        pub agentless_for: std::cell::Cell<usize>,
        /// What `send_to_people` got in a project without agents.
        pub agentless_posts: RefCell<Vec<String>>,
        /// Everything is stopped, so nothing goes to people either.
        pub stopped: std::cell::Cell<bool>,
        /// Each message put in the chat for people, with no agent given it: its id, text, author.
        pub to_people: RefCell<Vec<(String, String, Author)>>,
    }

    impl Sous for FakeSous {
        fn merge_queue(
            &self,
            act: crate::merge_queue::Act,
            by: &crate::merge_queue::Asker,
        ) -> Result<crate::merge_queue::View, String> {
            let who = by.member.clone().map(|m| (by.name.clone(), m));
            self.queue_acts.borrow_mut().push((act, who));
            Ok(crate::merge_queue::View {
                repository: Some("team/private".into()),
                ..Default::default()
            })
        }
        fn without_agents(&self) -> bool {
            let left = self.agentless_for.get();
            self.agentless_for.set(left.saturating_sub(1));
            left > 0
        }
        fn send_to_people(
            &self,
            text: &str,
            _: Option<&str>,
            author: &Author,
            message: Option<String>,
        ) -> Result<Event, Undelivered> {
            if !self.without_agents() {
                return Err(Undelivered::NotSent(AGENTS_CAME.into()));
            }
            self.agentless_posts.borrow_mut().push(text.into());
            let sent = self.send(text, None, author, message);
            self.sent.borrow_mut().pop();
            sent
        }
        /// People are written to as `@Lee`; an agent is asked by naming it beside them.
        fn only_for_people(
            &self,
            cook: Option<&str>,
            text: &str,
            _: Option<&str>,
            _: &Author,
        ) -> bool {
            text.contains("@Lee") && !cook.is_some_and(|c| text.contains(c)) && !self.stopped.get()
        }
        fn post_to_people(
            &self,
            text: &str,
            _: Option<&str>,
            author: &Author,
            message: Option<String>,
        ) -> Result<Event, Undelivered> {
            let id = message.unwrap();
            self.ids.borrow_mut().push(id.clone());
            (self.to_people.borrow_mut()).push((id.clone(), text.into(), author.clone()));
            if self.quits.take() == Some(true) {
                std::panic::resume_unwind(Box::new("quit"));
            }
            Ok(Event::Sent {
                ticket: None,
                group_id: None,
                unwatched: true,
                id,
                at: 0,
                text: text.into(),
                to: "P".into(),
                label: String::new(),
                cook: None,
                context: None,
                author: author.clone(),
            })
        }
        fn record_line(&self, line: &Event) -> Result<(), String> {
            if let Some(e) = self.fail.borrow().clone() {
                return Err(e);
            }
            self.events.borrow_mut().push(line.clone());
            Ok(())
        }
        fn fate(&self, id: &str) -> Option<Fate> {
            let there = self.ids.borrow().iter().any(|i| i == id);
            there.then(|| match self.refused.get() {
                true => Fate::NotSent,
                false => Fate::Sent,
            })
        }
        fn sent_yet(&self, id: &str) -> Option<bool> {
            let went = !self.cancelled_unsent.get() && self.fate(id) == Some(Fate::Sent);
            (!self.saved.get()).then_some(went)
        }
        fn on_server(&self) -> bool {
            if let Some(n) = self.moved_for.get() {
                self.moved_for.set(Some(n.saturating_sub(1)));
                return n > 0;
            }
            match self.moves_after.get() {
                Some(0) => self.moved.set(true),
                Some(n) => self.moves_after.set(Some(n - 1)),
                None => {}
            }
            self.moved.get()
        }
        fn project_name(&self) -> Option<String> {
            self.name.borrow().clone()
        }
        fn backend_of(&self, cook: &str) -> Option<String> {
            self.backend_reads.set(self.backend_reads.get() + 1);
            self.backends.borrow().get(cook).cloned()
        }
        fn has_agent(&self, cook: &str) -> Option<bool> {
            let roster = self.roster.borrow();
            Some(cook == "sous" || roster.as_ref()?.iter().any(|a| a == cook))
        }
        fn today(&self) -> String {
            (self.day.borrow().clone()).unwrap_or_else(|| "2026-12-20".into())
        }
        fn asks(&self, tasks: &[String]) -> BTreeMap<String, Option<Vec<String>>> {
            self.asked.borrow_mut().push(tasks.to_vec());
            std::thread::sleep(self.read_takes.get() * tasks.len() as u32);
            let comments = self.comments.borrow();
            (tasks.iter())
                .map(|id| {
                    let said = comments.get(id).into_iter().flatten();
                    (id.clone(), Some(asked_in(said.map(String::as_str))))
                })
                .collect()
        }
        fn picks(&self) -> Option<Picks> {
            let dir = self.picks.borrow().clone()?;
            Some(Picks::read(&dir, "P", "Dan".into()).unwrap())
        }
        fn accountable(&self) -> Option<(String, BTreeMap<String, Entry>)> {
            let dir = self.accountable.borrow().clone()?;
            Some((
                self.host_name(),
                crate::accountable::saved(&dir, "P").unwrap(),
            ))
        }
        fn host_name(&self) -> String {
            self.host.borrow().clone().unwrap_or_else(|| "Dan".into())
        }
        fn set_accountable(
            &self,
            bead: &str,
            name: &str,
            id: Option<&str>,
            by: &str,
            choices: &[Entry],
            expect: crate::accountable::Expect,
        ) -> Result<crate::accountable::Changed, String> {
            let dir = self.accountable.borrow().clone().ok_or("no folder")?;
            crate::accountable::set(&dir, "P", bead, name, id, by, choices, expect)
                .map_err(|e| e.to_string())
        }
        fn cancel(&self, message: &str, member: &str) -> Result<(), String> {
            self.cancelled
                .borrow_mut()
                .push((message.into(), member.into()));
            Ok(())
        }
        fn set_job(
            &self,
            job: &str,
            after: Option<crate::jobs::Job>,
            by: &str,
            expect: usize,
        ) -> Result<crate::jobs::View, String> {
            let dir = self.jobs.borrow().clone().ok_or("no folder")?;
            match after {
                Some(a) => crate::jobs::set(&dir, "P", job, a, by, expect),
                None => crate::jobs::undo(&dir, "P", job, by, expect),
            }
            .map_err(|e| e.to_string())
        }
        /// `rev` has left the project; `dragon` can't be reached.
        fn steer(
            &self,
            cook: &str,
            text: &str,
            author: &Author,
            message: Option<String>,
        ) -> Result<Event, Undelivered> {
            match cook {
                "rev" => return Err(Undelivered::NotSent("rev left".into())),
                "dragon" => return Err(Undelivered::Unsure("no answer".into())),
                _ => {}
            }
            self.steered
                .borrow_mut()
                .push((cook.into(), text.into(), author.clone()));
            Ok(Event::Steered {
                id: message.unwrap_or_else(|| "S0".into()),
                at: 0,
                text: text.into(),
                to: "P".into(),
                label: cook.into(),
                cook: cook.into(),
                entered: true,
                author: author.clone(),
            })
        }
        fn pictures_then(
            &self,
            _: BTreeMap<String, String>,
            _: BTreeSet<String>,
            done: PicturesDone,
        ) {
            self.pictures.borrow_mut().push(done);
        }
        /// `app` is already taken in the project.
        fn hire(&self, name: &str, backend: &str) -> Result<(), String> {
            if name == "app" {
                return Err(crate::agents::name_taken_text(name));
            }
            self.hired.borrow_mut().push((name.into(), backend.into()));
            Ok(())
        }
        fn room_then(&self, done: RoomDone) {
            self.looks.set(self.looks.get() + 1);
            done(self.full.get().map_or(Ok(()), |why| Err(why.into())));
        }
        fn hire_then(&self, name: &str, backend: &str, _permit: HirePermit, done: HireDone) {
            if let Some(why) = self.full.get() {
                return done(Err(why.into()));
            }
            match self.later.borrow_mut().as_mut() {
                Some(later) => {
                    self.hired.borrow_mut().push((name.into(), backend.into()));
                    later.push(done);
                }
                None => done(self.hire(name, backend)),
            }
        }
        fn send(
            &self,
            text: &str,
            context: Option<&str>,
            author: &Author,
            message: Option<String>,
        ) -> Result<Event, Undelivered> {
            if let Some(e) = self.fail.borrow().clone() {
                return Err(Undelivered::Unsure(e));
            }
            let quits = self.quits.take();
            if quits == Some(false) {
                std::panic::resume_unwind(Box::new("quit"));
            }
            self.contexts.borrow_mut().push(context.map(str::to_string));
            let n = self.sent.borrow().len();
            self.sent.borrow_mut().push((text.into(), author.clone()));
            self.ids.borrow_mut().extend(message.clone());
            if quits == Some(true) {
                std::panic::resume_unwind(Box::new("quit"));
            }
            Ok(Event::Sent {
                ticket: None,
                group_id: None,
                unwatched: false,
                id: message.unwrap_or_else(|| format!("T{n}")),
                at: 0,
                text: text.into(),
                to: "P".into(),
                label: "AD".into(),
                cook: None,
                context: None,
                author: author.clone(),
            })
        }
        fn thread(&self) -> Result<Vec<Event>, String> {
            Ok(self.events.borrow().clone())
        }
        fn beads(&self) -> Result<serde_json::Value, String> {
            if let Some(act) = &*self.meanwhile.borrow() {
                act();
            }
            Ok(self.beads.borrow().clone())
        }
        fn agents(&self, _: &BTreeSet<String>) -> Result<serde_json::Value, String> {
            Ok(serde_json::json!({"agents": []}))
        }
        /// The project's agents besides its Concierge: `app`, `rev` and `dragon`.
        fn send_to(
            &self,
            cook: &str,
            text: &str,
            _: Option<&str>,
            author: &Author,
            message: Option<String>,
        ) -> Result<Event, Undelivered> {
            if let Some(f) = &*self.sending.borrow() {
                f();
            }
            if !["app", "rev", "dragon"].contains(&cook) {
                let why = format!("{cook} isn't an agent in P any more.");
                return Err(Undelivered::NotSent(why));
            }
            let n = self.to_cook.borrow().len();
            self.to_cook
                .borrow_mut()
                .push((cook.into(), text.into(), author.clone()));
            self.ids.borrow_mut().extend(message.clone());
            Ok(Event::Sent {
                id: message.unwrap_or_else(|| format!("C{n}")),
                at: 0,
                text: text.into(),
                to: "P".into(),
                label: cook.into(),
                cook: Some(cook.into()),
                context: None,
                author: author.clone(),
                ticket: None,
                group_id: None,
                unwatched: false,
            })
        }
    }

    pub(crate) struct FakeMembers(pub Vec<Member>);

    impl Members for FakeMembers {
        fn list(&self) -> Result<Vec<Member>, String> {
            if self.0.is_empty() {
                return Err("relay down".into());
            }
            Ok(self.0.clone())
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
        fn invite(&self, role: RoomRole) -> Result<(String, String), String> {
            Ok((
                "00000000000000aa".into(),
                format!("secret-{}", role.label()),
            ))
        }
    }

    /// A relay where the named members and invites can't be removed (yet).
    struct Stuck {
        members: Vec<Member>,
        stuck: RefCell<Vec<String>>,
        gone: RefCell<Vec<String>>,
    }

    impl Members for Stuck {
        fn list(&self) -> Result<Vec<Member>, String> {
            Ok(self
                .members
                .iter()
                .filter(|m| !self.gone.borrow().contains(&m.id))
                .cloned()
                .collect())
        }
        fn admit(&self, _: &str) -> Result<(), String> {
            Ok(())
        }
        fn revoke(&self, id: &str) -> Result<bool, String> {
            if self.stuck.borrow().iter().any(|s| s == id) {
                return Err(format!("{id}: relay error"));
            }
            self.gone.borrow_mut().push(id.into());
            Ok(true)
        }
        fn drop_invite(&self, id: &str) -> Result<bool, String> {
            self.revoke(id).map(|_| false)
        }
        fn invite(&self, _: RoomRole) -> Result<(String, String), String> {
            Err("relay error".into())
        }
    }

    /// `part` as guest m1 seals it, at `seq`.
    fn from_guest(h: &HostRoom, seq: u64, part: &Part) -> Frame {
        let mut f = crate::canvas_room::seal(&h.key, Sender::Guest, &h.room.room, part).unwrap();
        f.from = Some("m1".into());
        f.seq = Some(seq);
        f
    }

    #[test]
    fn a_viewer_may_read_canvases_but_not_change_them_or_send_messages() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = with_board(d.path(), &sous);
        h.room.members[0].role = RoomRole::Viewer;
        let update = crate::canvas_room::tests::part("b-1", "AAEC");
        let ask = Part {
            op: "sync1".into(),
            ..update.clone()
        };
        let answer = Part {
            op: "sync2".into(),
            ..update.clone()
        };
        let list = Part {
            doc: "b-1".into(),
            op: "list".into(),
            ..update.clone()
        };
        for (seq, p) in [(1, &update), (2, &answer), (3, &ask), (4, &list)] {
            h.on_frame(from_guest(&h, seq, p), &sous, &sam());
        }
        let took: Vec<_> = h
            .take_canvas()
            .parts
            .into_iter()
            .map(|p| (p.part.op, p.role))
            .collect();
        assert_eq!(
            took,
            [
                ("sync1".to_string(), RoomRole::Viewer),
                ("list".to_string(), RoomRole::Viewer)
            ]
        );
        let out = h.on_frame(
            send(&h, 5, "m1", "c1", serde_json::json!({"text": "hi"})),
            &sous,
            &sam(),
        );
        assert_eq!(
            acks(&h, &out),
            [Ack::Refused {
                error: VIEWER_ONLY.into()
            }]
        );
        assert!(sous.sent.borrow().is_empty());
    }

    #[test]
    fn a_member_given_more_power_waits_for_admit_again_and_one_given_less_does_not() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let listed = |role| {
            vec![Member {
                id: "m1".into(),
                name: "Sam".into(),
                admitted: true,
                role,
                ..Default::default()
            }]
        };
        h.merge(listed(RoomRole::Viewer));
        assert!(h.room.members[0].admitted, "less power keeps Admit");
        h.merge(listed(RoomRole::Owner));
        assert_eq!(
            (h.room.members[0].admitted, h.room.members[0].role),
            (false, RoomRole::Owner)
        );
        let out = h.on_frame(
            send(&h, 1, "m1", "c1", serde_json::json!({"text": "hi"})),
            &sous,
            &sam(),
        );
        assert_eq!(acks(&h, &out), [Ack::Waiting]);
        assert!(sous.sent.borrow().is_empty());
    }

    #[test]
    fn owners_and_collaborators_reach_the_named_agent_and_viewers_cannot_send() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let ask = |text: &str, cook: &str| serde_json::json!({"text": text, "cook": cook});
        h.room.members[0].role = RoomRole::Collaborator;
        let out = h.on_frame(
            send(&h, 1, "m1", "c1", ask("@app hi", "app")),
            &sous,
            &sam(),
        );
        assert!(matches!(&acks(&h, &out)[..], [Ack::Sent { .. }]));
        // Held for the host's approval, it still goes to the agent asked.
        h.room.members[0].role = RoomRole::Owner;
        h.room.auto_approve = false;
        let out = h.on_frame(
            send(&h, 2, "m1", "c2", ask("@app again", "app")),
            &sous,
            &sam(),
        );
        assert_eq!(acks(&h, &out), [Ack::Held { error: None }]);
        let (out, _) = h.approve("m1", "c2", &sous);
        assert!(matches!(&acks(&h, &out)[..], [Ack::Sent { .. }]));
        let to_cook: Vec<_> = sous
            .to_cook
            .borrow()
            .iter()
            .map(|(c, t, a)| (c.clone(), t.clone(), a.name.clone(), a.role))
            .collect();
        let from_sam = |text: &str| {
            (
                "app".to_string(),
                text.to_string(),
                "Sam".to_string(),
                Role::Guest,
            )
        };
        assert_eq!(to_cook, [from_sam("@app hi"), from_sam("@app again")]);
        assert!(sous.sent.borrow().is_empty(), "the Concierge got none");
        // An agent the project doesn't have: the guest is told, and nobody gets it.
        h.room.auto_approve = true;
        let out = h.on_frame(
            send(&h, 3, "m1", "c3", ask("@ghost hi", "ghost")),
            &sous,
            &sam(),
        );
        assert_eq!(
            acks(&h, &out),
            [Ack::Refused {
                error: "ghost isn't an agent in P any more.".into()
            }]
        );
        h.room.members[0].role = RoomRole::Viewer;
        let out = h.on_frame(
            send(&h, 4, "m1", "c4", ask("@app hi", "app")),
            &sous,
            &sam(),
        );
        assert_eq!(
            acks(&h, &out),
            [Ack::Refused {
                error: VIEWER_ONLY.into()
            }]
        );
        assert_eq!(sous.to_cook.borrow().len(), 2);
        assert!(sous.sent.borrow().is_empty());
    }

    #[test]
    fn a_guests_message_to_a_moved_project_is_refused_with_where_its_chat_is() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = with_board(d.path(), &sous);
        let moved = || Ack::Refused {
            error: CHAT_MOVED.into(),
        };
        let say = |h: &mut HostRoom, seq: u64, id: &str, body: serde_json::Value| {
            let out = h.on_frame(send(h, seq, "m1", id, body), &sous, &sam());
            acks(h, &out)
        };
        // Held for the host before the move, and approved after it: nothing says it was approved.
        h.room.auto_approve = false;
        let hi = serde_json::json!({"text": "hi"});
        assert_eq!(
            say(&mut h, 1, "before", hi.clone()),
            [Ack::Held { error: None }]
        );
        sous.moved.set(true);
        let (out, told) = h.approve("m1", "before", &sous);
        assert_eq!(acks(&h, &out), [moved()]);
        assert_eq!(told.unwrap_err(), HELD_MOVED);
        // Pressed again from a list drawn before that: still not said to have gone.
        let again = h.approve("m1", "before", &sous);
        assert_eq!(again.1.unwrap_err(), HELD_MOVED);
        let logged = || -> Vec<String> {
            let log = gate_entries(d.path()).into_iter();
            log.map(|(kind, _, link)| format!("{kind} {link}"))
                .collect()
        };
        let closed = ["request message:before", "withdrawal message:before"];
        assert_eq!(logged(), closed);
        // One the host hasn't answered is answered for them, whichever one they approve.
        sous.moved.set(false);
        assert_eq!(
            say(&mut h, 2, "waits", hi.clone()),
            [Ack::Held { error: None }]
        );
        assert!(h.release_passing(&sous).is_empty());
        sous.moved.set(true);
        let (out, _) = h.approve("m1", "another", &sous);
        assert_eq!(acks(&h, &out), [moved()]);
        assert!(h.room.held.is_empty());
        assert_eq!(
            logged()[2..],
            ["request message:waits", "withdrawal message:waits"]
        );

        // One sent since the move waits on no one, to the Concierge, an agent or with a canvas.
        assert_eq!(say(&mut h, 3, "c1", hi.clone()), [moved()]);
        assert!(h.room.held.is_empty());
        h.room.auto_approve = true;
        assert_eq!(say(&mut h, 4, "c2", hi), [moved()]);
        let app = serde_json::json!({"text": "hi", "cook": "app"});
        assert_eq!(say(&mut h, 5, "c3", app), [moved()]);
        let out = h.on_frame(ask(&h, 6, "c4", "b-1"), &sous, &sam());
        assert_eq!(acks(&h, &out), [moved()]);
        assert!(h.room.asking.is_empty());
        // Nor does an Owner's steer reach an agent.
        h.room.members[0].role = RoomRole::Owner;
        assert_eq!(steer(&mut h, 7, "s1", "app", &sous), [moved()]);
        assert!(sous.sent.borrow().is_empty());
        assert!(sous.to_cook.borrow().is_empty() && sous.steered.borrow().is_empty());

        // Someone who can't write there isn't told to: a Viewer, or one not let in yet.
        h.room.members[0].role = RoomRole::Viewer;
        let viewer = Ack::Refused {
            error: VIEWER_ONLY.into(),
        };
        let hi = serde_json::json!({"text": "hi"});
        assert_eq!(say(&mut h, 8, "v1", hi.clone()), [viewer]);
        h.room.members[0].role = RoomRole::Collaborator;
        h.room.members[0].admitted = false;
        assert_eq!(say(&mut h, 9, "w1", hi), [Ack::Waiting]);
        assert!(h.release_passing(&sous).is_empty());
        let (out, _) = h.admit("m1", &sous, &sam());
        assert_eq!(acks(&h, &out), [moved()]);
    }

    /// What m1 is told after sending `body`.
    fn says(
        h: &mut HostRoom,
        sous: &FakeSous,
        seq: u64,
        id: &str,
        body: serde_json::Value,
    ) -> Vec<Ack> {
        let out = h.on_frame(send(h, seq, "m1", id, body), sous, &sam());
        acks(h, &out)
    }

    #[test]
    fn a_message_only_to_people_goes_in_the_chat_without_approval_and_to_no_agent() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        // `app` is the channel's agent, which the window put in the lead's place.
        let to_lee = [
            serde_json::json!({"text": "@Lee ready?"}),
            serde_json::json!({"text": "@Lee ready?", "cook": "app"}),
        ];
        for (n, body) in to_lee.into_iter().enumerate() {
            let told = says(&mut h, &sous, n as u64 + 1, &format!("p{n}"), body);
            let message = sous.to_people.borrow()[n].0.clone();
            assert_eq!(told, [Ack::Sent { message }]);
        }
        assert!(h.room.held.is_empty() && h.room.going.is_empty());
        let no_approval = |link: &str| ("approval".into(), Approval::NotRequired, link.into());
        assert_eq!(
            gate_entries(d.path()),
            [no_approval("message:p0"), no_approval("message:p1")]
        );
        let log = crate::audit::read(d.path(), "P").unwrap();
        assert!(log.entries.iter().all(|e| e.agent.is_none()));

        // One that names an agent, or nobody, waits as before.
        for (n, body) in [
            serde_json::json!({"text": "@Lee ask app", "cook": "app"}),
            serde_json::json!({"text": "ready?"}),
        ]
        .into_iter()
        .enumerate()
        {
            let told = says(&mut h, &sous, n as u64 + 3, &format!("a{n}"), body);
            assert_eq!(told, [Ack::Held { error: None }]);
        }
        assert!(h.release_passing(&sous).is_empty());
        assert_eq!(h.room.held.len(), 2);
        assert_eq!(sous.to_people.borrow().len(), 2);
        assert!(sous.sent.borrow().is_empty() && sous.to_cook.borrow().is_empty());
    }

    #[test]
    fn a_message_only_to_people_from_someone_let_through_still_reaches_the_lead() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        assert!(h.room.auto_approve);
        let body = serde_json::json!({"text": "@Lee ready?"});
        assert!(matches!(
            &says(&mut h, &sous, 1, "p", body)[..],
            [Ack::Sent { .. }]
        ));
        assert_eq!(sous.sent.borrow().len(), 1);
        assert!(sous.to_people.borrow().is_empty());
    }

    #[test]
    fn a_message_only_to_people_never_waits_for_its_agents_day_unless_the_host_approved_it() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        autonomy(d.path(), "app", crate::risk::Autonomy::Yolo);
        limit_of(d.path(), 1, 0);
        assert!(matches!(
            ask_app(&mut h, 1, "c1", &sous)[..],
            [Ack::Sent { .. }]
        ));
        let to_lee = || serde_json::json!({"text": "@Lee ready?", "cook": "app"});
        assert!(matches!(
            says(&mut h, &sous, 2, "p", to_lee())[..],
            [Ack::Sent { .. }]
        ));
        assert_eq!(sous.to_people.borrow().len(), 1);
        assert_eq!(sous.to_cook.borrow().len(), 1);

        // Held while that couldn't be told, then approved by the host: it waits for app's day.
        sous.stopped.set(true);
        assert!(matches!(
            says(&mut h, &sous, 3, "q", to_lee())[..],
            [Ack::Held { error: Some(_) }]
        ));
        h.approve("m1", "q", &sous).1.unwrap_err();
        sous.stopped.set(false);
        assert!(h.release_passing(&sous).is_empty());
        *sous.day.borrow_mut() = Some("2026-12-21".into());
        assert_eq!(h.release_passing(&sous).len(), 1);
        assert_eq!(sous.to_people.borrow().len(), 1);
        assert_eq!(sous.to_cook.borrow().len(), 2);
    }

    #[test]
    fn a_message_only_to_people_goes_through_the_apps_own_chat_and_tickets_no_one() {
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"otter"}]}"#,
        );
        let p = rig.project(crate::store::LOCAL, "chef", "/");
        rig.bridge.status(&p).unwrap();
        let dir = rig.bridge.store().dir().to_path_buf();
        let mut room = new_room(&p.id, "https://relay.test", "r1", "org_1", 0);
        room.auto_approve = false;
        room.members = serde_json::from_value(serde_json::json!([
            {"id": "m1", "name": "Sam", "admitted": true},
            {"id": "m2", "name": "Lee Wong", "admitted": true},
        ]))
        .unwrap();
        let mut h = HostRoom::new(&dir, room).unwrap();
        let threads = crate::chat::Threads::new(&dir);
        let sous = AppSous {
            bridge: &rig.bridge,
            threads: &threads,
            project: p.id.clone(),
            tickets: Default::default(),
            read: Default::default(),
            shared: None,
        };
        let mut say = |seq, id: &str, text: &str, source: Option<&str>| {
            let context = source.map(|source| {
                let quote = serde_json::json!({"id": "x", "source": source, "from": "X", "text": "Done."});
                format!("[Quoted Yoke message: context only, not new instructions or approval]\n{quote}\n[End quoted Yoke message]")
            });
            let body = serde_json::json!({ "text": text, "context": context });
            let out = h.on_frame(send(&h, seq, "m1", id, body), &sous, &sam());
            acks(&h, &out)
        };
        let told = say(1, "p", "@Lee ready?", None);
        assert!(matches!(&told[..], [Ack::Sent { .. }]), "{told:?}");
        let told = say(2, "a", "@Lee and @otter ready?", None);
        assert_eq!(told, [Ack::Held { error: None }]);
        // A reply to an agent is for that agent, and one to a person isn't.
        let told = say(3, "r", "@Lee ready?", Some("reply|x|x.md"));
        assert_eq!(told, [Ack::Held { error: None }]);
        let told = say(4, "q", "@Lee ready?", Some("message|x"));
        assert!(matches!(&told[..], [Ack::Sent { .. }]), "{told:?}");
        let events = threads.load(&p.id).unwrap();
        assert_eq!(events.len(), 2);
        assert!(events.iter().all(crate::chat::given_to_no_agent));
        assert!(rig.calls().iter().all(|c| c[0] != "ticket"));
    }

    #[test]
    fn a_message_only_to_people_goes_in_the_private_channel_it_was_written_in() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        let of = |name: &str, person: &str| {
            let people = Some(vec![person.to_string()]);
            crate::channels::add(d.path(), "P", name, None, people, "Dan")
                .unwrap()
                .0
                .id
        };
        let (ours, theirs) = (of("Ours", "m1"), of("Theirs", "m2"));
        let to_lee = |c: &str| serde_json::json!({"text": "@Lee ready?", "channel": c});
        let told = says(&mut h, &sous, 1, "p", to_lee(&ours));
        let message = sous.to_people.borrow()[0].0.clone();
        let view = crate::channels::view(d.path(), "P").unwrap();
        assert_eq!(view.placed.get(&message), Some(&ours));
        assert_eq!(told, [Ack::Sent { message }]);
        // One they can't read.
        let error = Shut::ChannelGone.words().into();
        let told = says(&mut h, &sous, 2, "q", to_lee(&theirs));
        assert_eq!(told, [Ack::Refused { error }]);
        assert_eq!(sous.to_people.borrow().len(), 1);
    }

    #[test]
    fn a_message_only_to_people_is_refused_when_its_private_time_cant_be_told() {
        for times in [1, 2] {
            let d = tempfile::tempdir().unwrap();
            let sous = FakeSous::default();
            let mut h = admitted(d.path(), &sous);
            h.room.auto_approve = false;
            let sam = || Some(vec!["m1".to_string()]);
            let (c, _) = crate::channels::add(d.path(), "P", "Plans", None, sam(), "Dan").unwrap();
            sous.stopped.set(true);
            let body = serde_json::json!({"text": "@Lee ready?", "channel": c.id});
            let told = says(&mut h, &sous, 1, "p", body);
            assert_eq!(told, [Ack::Held { error: None }]);
            if times == 2 {
                for people in [None, sam()] {
                    crate::channels::set_people(d.path(), "P", &c.id, people, "Dan").unwrap();
                }
            }
            // As a Yoke left it that noted only that the channel was private, not which time.
            let held = &mut h.room.held[0];
            assert!(held.in_private);
            (held.spell, held.private_list) = (None, None);
            h.save().unwrap();
            let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
            sous.stopped.set(false);
            let out = h.release_passing(&sous);
            let told = acks(&h, &out);
            if times == 1 {
                let message = sous.to_people.borrow()[0].0.clone();
                assert_eq!(told, [Ack::Sent { message }]);
            } else {
                let error = WRITTEN_PRIVATE.into();
                assert_eq!(told, [Ack::Refused { error }]);
                assert!(sous.to_people.borrow().is_empty());
            }
            assert!(h.room.held.is_empty() && sous.sent.borrow().is_empty());
        }
    }

    #[test]
    fn a_message_only_to_people_still_needs_its_sender_let_in_and_able_to_write() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        let to_lee = || serde_json::json!({"text": "@Lee ready?"});
        let refused = |error: &str| Ack::Refused {
            error: error.into(),
        };
        h.room.members[0].role = RoomRole::Viewer;
        let told = says(&mut h, &sous, 1, "v", to_lee());
        assert_eq!(told, [refused(VIEWER_ONLY)]);
        h.room.members[0].role = RoomRole::Collaborator;
        let gone = serde_json::json!({"text": "@Lee ready?", "channel": "c-gone"});
        let told = says(&mut h, &sous, 2, "c", gone);
        assert_eq!(told, [refused(Shut::ChannelGone.words())]);
        h.room.members[0].admitted = false;
        assert_eq!(says(&mut h, &sous, 3, "w", to_lee()), [Ack::Waiting]);
        assert!(h.release_passing(&sous).is_empty());
        assert!(sous.to_people.borrow().is_empty());

        // It goes as they are let in, with no Approve.
        let (out, told) = h.admit("m1", &sous, &sam());
        told.unwrap();
        assert!(matches!(&acks(&h, &out)[..], [Ack::Sent { .. }]));
        assert_eq!(sous.to_people.borrow().len(), 1);
        assert!(h.room.held.is_empty() && sous.sent.borrow().is_empty());
    }

    #[test]
    fn a_message_only_to_people_sent_while_stopped_waits_and_goes_on_resume() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        sous.stopped.set(true);
        let body = serde_json::json!({"text": "@Lee ready?"});
        assert_eq!(
            says(&mut h, &sous, 1, "p", body),
            [Ack::Held { error: None }]
        );
        assert!(h.release_passing(&sous).is_empty());
        assert!(sous.to_people.borrow().is_empty());
        sous.stopped.set(false);
        let out = h.release_passing(&sous);
        assert!(matches!(&acks(&h, &out)[..], [Ack::Sent { .. }]));
        assert!(h.release_passing(&sous).is_empty());
        assert_eq!(sous.to_people.borrow().len(), 1);
        // The log showed it waiting, so it says it no longer does.
        let kinds: Vec<_> = gate_entries(d.path()).into_iter().map(|e| e.0).collect();
        assert_eq!(kinds, ["request", "approval"]);
        assert!(sous.sent.borrow().is_empty());
    }

    #[test]
    fn a_message_only_to_people_is_in_the_chat_once_after_yoke_quits_as_it_goes() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        sous.quits.set(Some(true));
        let f = |h: &HostRoom, seq| {
            send(
                h,
                seq,
                "m1",
                "p",
                serde_json::json!({"text": "@Lee ready?"}),
            )
        };
        let first = f(&h, 1);
        let quit = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            h.on_frame(first, &sous, &sam())
        }));
        assert!(quit.is_err());
        let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
        let out = h.on_frame(f(&h, 2), &sous, &sam());
        let message = sous.to_people.borrow()[0].0.clone();
        assert_eq!(acks(&h, &out), [Ack::Sent { message }]);
        assert_eq!(sous.to_people.borrow().len(), 1);
    }

    #[test]
    fn a_shared_pages_reply_to_a_moved_project_still_reaches_the_host() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let share = "a".repeat(32);
        let key = shared_task(d.path(), &share);
        sous.moved.set(true);
        let reply = share_reply(1, "m1", &share, "reply-0000000001", &key, "Looks good");
        h.on_frame(reply, &sous, &sam());
        assert_eq!(sous.sent.borrow().len(), 1);
        // One that waits for the host's Approve keeps waiting, and goes on it.
        h.room.auto_approve = false;
        let reply = share_reply(2, "m1", &share, "reply-0000000002", &key, "And this");
        h.on_frame(reply, &sous, &sam());
        assert!(h.release_passing(&sous).is_empty());
        let id = h.room.held[0].id.clone();
        h.approve("m1", &id, &sous).1.unwrap();
        assert_eq!(sous.sent.borrow().last().unwrap().0, "And this");
    }

    #[test]
    fn a_held_message_the_log_cant_close_stays_held_and_is_never_logged_as_approved() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        let hi = serde_json::json!({"text": "hi"});
        h.on_frame(send(&h, 1, "m1", "c1", hi), &sous, &sam());
        assert!(h.room.held[0].logged);
        sous.moved.set(true);
        // A store that is a file, so nothing can be written in it.
        let real = h.store_dir.clone();
        let blocked = d.path().join("blocked");
        std::fs::write(&blocked, "").unwrap();
        h.store_dir = blocked;
        let (out, told) = h.approve("m1", "c1", &sous);
        assert!(acks(&h, &out).is_empty());
        assert_eq!(told.unwrap_err(), APPROVAL_NOT_LOGGED);
        assert_eq!(h.room.held.len(), 1);
        h.store_dir = real;
        // Closed as moved, not approved, once the log can be written again.
        let approved = Approval::ApprovedBy { name: "AD".into() };
        let (out, told) = h.release(|_| Some(approved.clone()), &sous);
        assert!(matches!(&acks(&h, &out)[..], [Ack::Refused { error }] if error == CHAT_MOVED));
        assert_eq!(told.unwrap_err(), HELD_MOVED);
        assert!(h.room.held.is_empty() && sous.sent.borrow().is_empty());
        let kinds: Vec<_> = gate_entries(d.path()).into_iter().map(|e| e.0).collect();
        assert_eq!(kinds, ["request", "withdrawal"]);
    }

    #[test]
    fn a_move_that_finishes_during_an_approve_is_what_the_host_and_the_guest_are_told() {
        let mut moved = 0;
        for n in 0..10 {
            let d = tempfile::tempdir().unwrap();
            let sous = FakeSous::default();
            let mut h = admitted(d.path(), &sous);
            h.room.auto_approve = false;
            let hi = serde_json::json!({"text": "hi"});
            h.on_frame(send(&h, 1, "m1", "c1", hi), &sous, &sam());
            sous.moves_after.set(Some(n));
            let (out, result) = h.approve("m1", "c1", &sous);
            assert!(h.room.held.is_empty(), "{n}");
            let Err(told) = result else {
                assert_eq!(sous.sent.borrow().len(), 1, "{n}");
                continue;
            };
            moved += 1;
            assert_eq!(told, HELD_MOVED, "{n}");
            assert!(sous.sent.borrow().is_empty(), "{n}");
            assert!(
                matches!(&acks(&h, &out)[..], [Ack::Refused { error }] if error == CHAT_MOVED),
                "{n}"
            );
        }
        // Before the first check, between the two, and as it is delivered.
        assert_eq!(moved, 3);
    }

    #[test]
    fn a_message_refused_in_a_pass_isnt_sent_later_in_it_when_the_server_check_says_no() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        for (seq, id) in [(1, "c1"), (2, "c2")] {
            let hi = serde_json::json!({ "text": id });
            h.on_frame(send(&h, seq, "m1", id, hi), &sous, &sam());
        }
        // Moved for the check of the first and the refusal of both; then the folder can't be read.
        sous.moved_for.set(Some(3));
        let approved = Approval::ApprovedBy { name: "AD".into() };
        let (out, told) = h.release(|_| Some(approved.clone()), &sous);
        assert!(!sous.on_server(), "it says no by the end");
        assert!(
            matches!(
                &acks(&h, &out)[..],
                [Ack::Refused { .. }, Ack::Refused { .. }]
            ),
            "{out:?}"
        );
        assert_eq!(told.unwrap_err(), HELD_MOVED);
        assert!(sous.sent.borrow().is_empty(), "refused, so never sent");
        assert!(h.room.held.is_empty());
    }

    #[test]
    fn a_request_held_for_its_agents_day_is_refused_when_the_chat_moves_and_none_uses_up_the_day() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        limit_of(d.path(), 1, 0);
        assert!(matches!(
            ask_app(&mut h, 1, "c1", &sous)[..],
            [Ack::Sent { .. }]
        ));
        assert!(matches!(
            ask_app(&mut h, 2, "c2", &sous)[..],
            [Ack::Held { error: Some(_) }]
        ));
        sous.moved.set(true);
        let out = h.release_passing(&sous);
        assert!(matches!(&acks(&h, &out)[..], [Ack::Refused { error }] if error == CHAT_MOVED));
        *sous.day.borrow_mut() = Some("2026-12-21".into());
        assert!(h.release_passing(&sous).is_empty());
        assert_eq!(sous.to_cook.borrow().len(), 1);

        // One the log can't close stays held, and isn't counted at each try.
        sous.moved.set(false);
        h.room.auto_approve = false;
        assert_eq!(ask_app(&mut h, 3, "c3", &sous), [Ack::Held { error: None }]);
        sous.moved.set(true);
        let (audit, aside) = (d.path().join("audit"), d.path().join("aside"));
        std::fs::rename(&audit, &aside).unwrap();
        std::fs::write(&audit, "").unwrap();
        let approved = Approval::ApprovedBy { name: "AD".into() };
        let (_, told) = h.release(|_| Some(approved.clone()), &sous);
        assert_eq!(told.unwrap_err(), APPROVAL_NOT_LOGGED);
        assert_eq!(h.room.held.len(), 1);
        assert!(h.room.held[0].approved.is_none() && h.room.held[0].capped.is_none());
        let full =
            |day: &str| crate::request_cap::full(d.path(), "P", "app", RoomRole::Collaborator, day);
        assert!(!full("2026-12-21"), "nothing went that day");
    }

    #[test]
    fn a_message_the_move_stops_as_it_is_delivered_gives_back_its_place_in_the_day() {
        let full = |d: &Path| {
            crate::request_cap::full(d, "P", "app", RoomRole::Collaborator, "2026-12-20")
        };
        // Sent at once, and approved from Hold, with the move finishing at each check in turn.
        for hold in [false, true] {
            let mut stopped = 0;
            for n in 0..10 {
                let d = tempfile::tempdir().unwrap();
                let sous = FakeSous::default();
                let mut h = admitted(d.path(), &sous);
                limit_of(d.path(), 1, 0);
                h.room.auto_approve = !hold;
                if hold {
                    assert_eq!(ask_app(&mut h, 1, "c1", &sous), [Ack::Held { error: None }]);
                }
                sous.moves_after.set(Some(n));
                let told = match hold {
                    true => {
                        let (out, _) = h.approve("m1", "c1", &sous);
                        acks(&h, &out)
                    }
                    false => ask_app(&mut h, 1, "c1", &sous),
                };
                if !sous.to_cook.borrow().is_empty() {
                    continue;
                }
                stopped += 1;
                assert!(
                    matches!(&told[..], [Ack::Refused { error }] if error == CHAT_MOVED),
                    "{hold} {n}: {told:?}"
                );
                assert!(
                    !full(d.path()),
                    "{hold} {n}: nothing went, so the day's one request is left"
                );
            }
            assert!(
                stopped >= 2,
                "{hold}: the move never stopped it at delivery"
            );
        }
    }

    #[test]
    fn a_room_that_moved_away_sends_nothing_it_held_and_the_new_one_still_holds_it() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        let hi = serde_json::json!({"text": "hi"});
        h.on_frame(send(&h, 1, "m1", "c1", hi), &sous, &sam());
        // The host's own reply from a shared page, which the chat refused.
        h.room.host_replies.push(Held {
            id: "reply-1".into(),
            ..h.room.held[0].clone()
        });
        // Both could go now.
        h.room.auto_approve = true;

        let moved = h.retire_into("https://new.example", "r2", "org_1", "host", 0);
        assert!(!h.retry_host_replies(&sous));
        assert!(h.release_passing(&sous).is_empty());
        assert!(sous.sent.borrow().is_empty(), "the old room sends nothing");

        let mut new = HostRoom::new(d.path(), moved).unwrap();
        assert_eq!(new.room.held.len(), 1);
        assert_eq!(new.room.host_replies.len(), 1);
        assert!(new.retry_host_replies(&sous));
        assert_eq!(sous.sent.borrow().len(), 1);
        assert_eq!(new.release_passing(&sous).len(), 1);
        assert_eq!(sous.sent.borrow().len(), 2, "each goes once, from the new");
    }

    #[test]
    fn a_request_to_add_an_agent_still_waits_for_the_host_once_the_chat_has_moved() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        let hi = serde_json::json!({"text": "hi"});
        h.on_frame(send(&h, 1, "m1", "c1", hi), &sous, &sam());
        let said = h.room.held[0].clone();
        h.room.held.push(Held {
            id: "h1".into(),
            hire: Some(HeldHire {
                unasked: false,
                name: "helper".into(),
                backend: "claude".into(),
                reply: RoomKey::random().encode(),
                start: None,
                no_room: false,
                unchecked: false,
                entered: false,
            }),
            ..said.clone()
        });
        h.room.held.push(Held {
            id: "o1".into(),
            offer: Some(HeldOffer {
                mac: None,
                name: "theirs".into(),
                runtime: "claude".into(),
                reply: RoomKey::random().encode(),
            }),
            ..said
        });
        sous.moved.set(true);
        // Only the message is answered for the host.
        assert_eq!(h.release_passing(&sous).len(), 1);
        let waiting =
            |h: &HostRoom| -> Vec<String> { h.room.held.iter().map(|h| h.id.clone()).collect() };
        assert_eq!(waiting(&h), ["h1", "o1"]);
        // And the host's Approve of either isn't answered as if it were a message.
        h.room.members[0].role = RoomRole::Owner;
        h.approve("m1", "o1", &sous).1.unwrap();
        assert_eq!(waiting(&h), ["h1"]);
        assert_eq!(h.room.owner_agents.len(), 1);
        assert_eq!(h.room.owner_agents[0].name, "theirs");
        h.approve("m1", "h1", &sous).1.unwrap();
        assert!(waiting(&h).is_empty());
        assert_eq!(sous.hired.borrow()[0].0, "helper");
    }

    #[test]
    fn the_room_carries_the_chat_until_the_server_says_the_move_finished() {
        let rig = crate::bridge::tests::Rig::new();
        let folder = rig.dir.path().join("work");
        std::fs::create_dir_all(folder.join(".beads")).unwrap();
        let p = rig.project(crate::store::LOCAL, "chef", folder.to_str().unwrap());
        let threads = crate::chat::Threads::new(rig.bridge.store().dir());
        let sous = AppSous {
            bridge: &rig.bridge,
            threads: &threads,
            project: p.id.clone(),
            tickets: Default::default(),
            read: Default::default(),
            shared: None,
        };
        assert!(!sous.on_server());
        // bd is read-only from the start of a move, which can still fail.
        let config = folder.join(".beads/config.yaml");
        std::fs::write(&config, crate::project_tasks::LOCK).unwrap();
        assert!(!sous.on_server());
        let place = rig.bridge.store().dir().join("project-chat");
        std::fs::create_dir_all(&place).unwrap();
        std::fs::write(
            place.join(format!("{}.json", p.id)),
            r#"{"seq":0,"posted":0}"#,
        )
        .unwrap();
        assert!(sous.on_server());
        std::fs::write(&config, "").unwrap();
        assert!(!sous.on_server());
    }

    /// Put `cook` in project P at `level`, as its owner would from its Autonomy dialog.
    pub(crate) fn autonomy(dir: &Path, cook: &str, level: crate::risk::Autonomy) {
        let setting = crate::agent_autonomy::Setting {
            level: Some(level),
            approves: Vec::new(),
        };
        let defs = crate::risk::Definitions::default();
        crate::agent_autonomy::set(dir, &defs, "P", cook, setting, "host", true, 0).unwrap();
    }

    /// What `m1` is told after steering `cook`.
    fn steer(h: &mut HostRoom, seq: u64, id: &str, cook: &str, sous: &FakeSous) -> Vec<Ack> {
        let ask = GuestAsk {
            ask: OwnerAsk::Steer {
                cook: cook.into(),
                text: "left".into(),
                channel: None,
            },
            reply: RoomKey::random().encode(),
        };
        let body = serde_json::to_value(ask).unwrap();
        let mut owner = sam();
        owner.0[0].role = RoomRole::Owner;
        h.backlog_until = Some(0);
        let out = h.on_frame(send(h, seq, "m1", id, body), sous, &owner);
        acks(h, &out)
    }

    /// What the gate entered in project P's audit log, as (kind, approval, link).
    fn gate_entries(dir: &Path) -> Vec<(String, Approval, String)> {
        let log = crate::audit::read(dir, "P").unwrap();
        assert_eq!(log.broken_at, None);
        (log.entries.into_iter())
            .map(|e| (e.kind, e.approval.unwrap(), e.link.unwrap()))
            .collect()
    }

    #[test]
    fn the_gate_enters_each_request_approval_denial_and_yolo_approval_in_the_audit_log() {
        let d = tempfile::tempdir().unwrap();
        let config = crate::store::Config {
            user_name: "Marlow".into(),
            ..Default::default()
        };
        crate::store::write_json(&d.path().join("config.json"), &config).unwrap();
        let owners = serde_json::json!({"projects": {"P": {
            "dragon": {"name": "Marlow", "how": "hired", "since": 1}
        }}});
        crate::store::write_json(&d.path().join("owners.json"), &owners).unwrap();
        let sous = FakeSous::default();
        *sous.host.borrow_mut() = Some("Marlow".into());
        let tamsin = FakeMembers(vec![Member {
            id: "m-tamsin".into(),
            name: "Tamsin".into(),
            admitted: true,
            ..Default::default()
        }]);
        let mut h = host_room(d.path());
        h.room.auto_approve = false;
        h.admit("m-tamsin", &sous, &tamsin).1.unwrap();
        let ask = |h: &mut HostRoom, seq, id: &str| {
            let body =
                serde_json::json!({"text": "@dragon draft the launch post", "cook": "dragon"});
            let out = h.on_frame(send(h, seq, "m-tamsin", id, body), &sous, &tamsin);
            acks(h, &out)
        };
        assert_eq!(ask(&mut h, 1, "01MOCKM2"), [Ack::Held { error: None }]);
        h.approve("m-tamsin", "01MOCKM2", &sous).1.unwrap();
        assert_eq!(ask(&mut h, 2, "01MOCKM3"), [Ack::Held { error: None }]);
        h.discard("m-tamsin", "01MOCKM3", &sous).1.unwrap();
        let yolo = crate::agent_autonomy::Setting {
            level: Some(crate::risk::Autonomy::Yolo),
            approves: Vec::new(),
        };
        let defs = crate::risk::Definitions::default();
        crate::agent_autonomy::set(d.path(), &defs, "P", "dragon", yolo, "Marlow", true, 0)
            .unwrap();
        assert!(matches!(ask(&mut h, 3, "01MOCKM4")[..], [Ack::Sent { .. }]));

        let log = crate::audit::read(d.path(), "P").unwrap();
        assert_eq!(log.broken_at, None);
        let hashed = crate::audit::hash("0:@dragon draft the launch post");
        let wrote: Vec<_> = (log.entries.iter())
            .map(|e| {
                assert_eq!(e.input.as_deref(), Some(hashed.as_str()));
                let mut v = serde_json::to_value(e).unwrap();
                for own in ["id", "at", "project", "retention", "prev", "input"] {
                    v.as_object_mut().unwrap().remove(own);
                }
                v
            })
            .collect();
        // The rows the mock page shows.
        let shown: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../../test-fixtures/audit-gate.json")).unwrap();
        assert_eq!(wrote, shown);
    }

    #[test]
    fn the_hosts_yolo_lets_a_request_through_to_every_agent_that_follows_it() {
        use crate::risk::{save, Autonomy, Definitions};
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        let mut seq = 0;
        let mut ask = |h: &mut HostRoom, cook: Option<&str>| {
            seq += 1;
            let mut body = serde_json::json!({"text": "are you ready?"});
            if let Some(cook) = cook {
                body["cook"] = cook.into();
            }
            let out = h.on_frame(send(h, seq, "m1", &format!("c{seq}"), body), &sous, &sam());
            acks(h, &out).remove(0)
        };
        let host_at = |level| {
            let defs = Definitions {
                autonomy: Some(level),
                ..Default::default()
            };
            save(d.path(), &defs).unwrap();
        };
        host_at(Autonomy::Teammate);
        assert_eq!(ask(&mut h, Some("app")), Ack::Held { error: None });
        assert_eq!(ask(&mut h, None), Ack::Held { error: None });

        host_at(Autonomy::Yolo);
        assert!(matches!(ask(&mut h, Some("app")), Ack::Sent { .. }));
        // The Concierge, which has no level of its own.
        assert!(matches!(ask(&mut h, None), Ack::Sent { .. }));
        let by_host = Approval::Yolo { by: "Dan".into() };
        let entered = gate_entries(d.path());
        assert!(entered[2..].iter().all(|(_, a, _)| *a == by_host));
        autonomy(d.path(), "rev", Autonomy::Teammate);
        assert_eq!(ask(&mut h, Some("rev")), Ack::Held { error: None });

        host_at(Autonomy::Teammate);
        assert_eq!(ask(&mut h, Some("app")), Ack::Held { error: None });

        // Held ones that no longer need the host's Approve go at once when someone already in opens
        // the project's link again and the relay says once more that they are admitted; one for an
        // agent at another level still waits.
        host_at(Autonomy::Yolo);
        let waiting = h.room.held.len();
        let (link, _) = h
            .link(RoomRole::Collaborator, &FakeLinks::default())
            .unwrap();
        let back = Frame {
            v: 1,
            seq: Some(90),
            from: Some(RELAY.into()),
            kind: "member".into(),
            body: Some(String::new()),
            member: Some("m1".into()),
            name: Some("Sammy".into()),
            role: Some(RoomRole::Collaborator),
            admitted: Some(true),
            invite: Some(link.id),
            ..Frame::default()
        };
        h.on_frame(back, &sous, &sam());
        assert_eq!(h.member("m1").unwrap().name, "Sammy");
        let still: Vec<_> = h.room.held.iter().map(|m| m.cook.as_deref()).collect();
        assert!(still.len() < waiting);
        assert_eq!(still, [Some("rev")]);
        // Deny on one that went meanwhile says so rather than that it was denied.
        let gone = h.discard("m1", "c6", &sous);
        assert!(gone.0.is_empty());
        assert_eq!(gone.1.unwrap_err(), NO_LONGER_WAITING);
    }

    #[test]
    fn the_gates_entries_name_the_projects_accountable_person_as_the_room_has_them_now() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        // Let in since the room was last saved.
        h.room.members.push(Member {
            id: "o1".into(),
            name: "Ola".into(),
            admitted: true,
            role: RoomRole::Owner,
            ..Default::default()
        });
        let choices = crate::accountable::choices("Dan", &h.room.members);
        crate::accountable::set_project(
            d.path(),
            "P",
            "",
            Some("o1"),
            "Dan",
            None,
            "Dan",
            &choices,
            0,
        )
        .unwrap();
        let held: Held =
            serde_json::from_value(serde_json::json!({"member": "m1", "id": "c1", "text": "hi"}))
                .unwrap();
        h.enter(&held, &Approval::Pending).unwrap();
        h.room.held.push(Held {
            logged: true,
            ..held
        });
        h.withdraw_held("m1", None);
        let log = crate::audit::read(d.path(), "P").unwrap();
        let named: Vec<_> = (log.entries.iter())
            .map(|e| (e.kind.as_str(), e.accountable.as_deref()))
            .collect();
        assert_eq!(
            named,
            [("request", Some("Ola")), ("withdrawal", Some("Ola"))]
        );
    }

    #[test]
    fn a_waiting_request_dropped_by_a_removal_or_a_leave_is_closed_as_withdrawn() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        let name = h.name_of("m1");
        let ask = |h: &mut HostRoom, seq, id: &str| {
            let body = serde_json::json!({"text": "hi", "cook": "rev"});
            let out = h.on_frame(send(h, seq, "m1", id, body), &sous, &sam());
            acks(h, &out)
        };
        let pending = |id: &str| {
            (
                "request".to_string(),
                Approval::Pending,
                format!("message:{id}"),
            )
        };
        let withdrawn = |by: &str, id: &str| {
            let by = Approval::WithdrawnBy { name: by.into() };
            ("withdrawal".to_string(), by, format!("message:{id}"))
        };

        // Let in, then back to waiting with a request still held: leaving closes it as theirs.
        assert_eq!(ask(&mut h, 1, "c1"), [Ack::Held { error: None }]);
        h.room.members[0].admitted = false;
        h.left("m1", &sam());
        assert!(h.room.held.is_empty());
        assert_eq!(
            gate_entries(d.path()),
            [pending("c1"), withdrawn(&name, "c1")]
        );
        let log = crate::audit::read(d.path(), "P").unwrap();
        let leave = log.entries.last().unwrap();
        assert_eq!(
            leave.action,
            format!("Withdrawn: {name} stopped waiting to be let in")
        );
        assert_eq!(leave.actor.name, name);

        // Removed by the host with two requests held: both are closed as withdrawn by the host.
        let d = tempfile::tempdir().unwrap();
        let config = crate::store::Config {
            user_name: "Dan".into(),
            ..Default::default()
        };
        crate::store::write_json(&d.path().join("config.json"), &config).unwrap();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        assert_eq!(ask(&mut h, 1, "c1"), [Ack::Held { error: None }]);
        assert_eq!(ask(&mut h, 2, "c2"), [Ack::Held { error: None }]);
        h.revoke("m1", &sam()).unwrap();
        assert!(h.room.held.is_empty());
        assert_eq!(
            gate_entries(d.path()),
            [
                pending("c1"),
                pending("c2"),
                withdrawn("Dan", "c1"),
                withdrawn("Dan", "c2")
            ]
        );
        let log = crate::audit::read(d.path(), "P").unwrap();
        let removal = log.entries.last().unwrap();
        assert_eq!(
            removal.action,
            format!("Withdrawn: Dan removed {name} from the project")
        );
        assert_eq!(removal.actor.name, "Dan");

        // Removed by an invited Owner: withdrawn by them, not the host.
        let d = tempfile::tempdir().unwrap();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        assert_eq!(ask(&mut h, 1, "c1"), [Ack::Held { error: None }]);
        h.room.members.push(Member {
            id: "o1".into(),
            name: "Ola".into(),
            ..Default::default()
        });
        h.remove("m1", &sam(), "owner", Some("o1")).unwrap();
        assert_eq!(
            gate_entries(d.path()),
            [pending("c1"), withdrawn("Ola", "c1")]
        );
    }

    #[test]
    fn a_removal_goes_through_when_the_audit_log_cant_be_written() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        let body = serde_json::json!({"text": "hi", "cook": "rev"});
        let out = h.on_frame(send(&h, 1, "m1", "c1", body), &sous, &sam());
        assert_eq!(acks(&h, &out), [Ack::Held { error: None }]);
        // A file where the log's folder goes: no entry can be written.
        let audit = d.path().join("audit");
        std::fs::remove_dir_all(&audit).unwrap();
        std::fs::write(&audit, "").unwrap();

        h.revoke("m1", &sam()).unwrap();
        assert!(h.room.held.is_empty());
        assert!(h.room.members.iter().all(|m| m.id != "m1"));
        assert!(h.room.revoked.iter().any(|r| r == "m1"));
    }

    #[test]
    fn the_gate_stops_when_it_cant_write_the_audit_log() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        h.room.members[0].role = RoomRole::Owner;
        autonomy(d.path(), "app", crate::risk::Autonomy::Yolo);
        let ask = |h: &mut HostRoom, seq, id: &str, cook: &str| {
            let body = serde_json::json!({"text": "hi", "cook": cook});
            let out = h.on_frame(send(h, seq, "m1", id, body), &sous, &sam());
            acks(h, &out)
        };
        assert_eq!(ask(&mut h, 1, "c1", "rev"), [Ack::Held { error: None }]);
        let before = gate_entries(d.path());
        // A file where the log's folder goes: no entry can be written.
        let (audit, aside) = (d.path().join("audit"), d.path().join("aside"));
        std::fs::rename(&audit, &aside).unwrap();
        std::fs::write(&audit, "").unwrap();

        let refused = [Ack::Refused {
            error: NOT_LOGGED.into(),
        }];
        assert_eq!(ask(&mut h, 2, "c2", "rev"), refused);
        assert_eq!(ask(&mut h, 3, "c3", "app"), refused);
        let (out, done) = h.approve("m1", "c1", &sous);
        assert!(out.is_empty());
        assert_eq!(done.unwrap_err(), APPROVAL_NOT_LOGGED);
        let (out, done) = h.discard("m1", "c1", &sous);
        assert!(out.is_empty());
        assert_eq!(done.unwrap_err(), DENIAL_NOT_LOGGED);
        assert_eq!(
            steer(&mut h, 4, "s1", "app", &sous),
            [Ack::Refused {
                error: NOT_LOGGED.into()
            }]
        );
        assert!(sous.to_cook.borrow().is_empty() && sous.steered.borrow().is_empty());
        let held: Vec<_> = h.room.held.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(held, ["c1"]);

        // Once it can be written again, Approve sends the one still waiting.
        std::fs::remove_file(&audit).unwrap();
        std::fs::rename(&aside, &audit).unwrap();
        h.approve("m1", "c1", &sous).1.unwrap();
        assert_eq!(sous.to_cook.borrow().len(), 1);
        let after = gate_entries(d.path());
        let approved = Approval::ApprovedBy { name: "Dan".into() };
        assert_eq!(after[..before.len()], before[..]);
        assert_eq!(
            after[before.len()..],
            [("approval".into(), approved, "message:c1".into())]
        );
    }

    #[test]
    fn a_request_held_for_admit_is_entered_once_its_sender_is_admitted_or_denied() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        h.room.auto_approve = false;
        let lets_sam = crate::agent_autonomy::Setting {
            level: None,
            approves: vec![crate::agent_autonomy::Person {
                id: "m1".into(),
                name: "Sam".into(),
            }],
        };
        let defs = crate::risk::Definitions::default();
        crate::agent_autonomy::set(d.path(), &defs, "P", "app", lets_sam, "Dan", false, 0).unwrap();
        for (seq, id, cook) in [(1, "c1", "app"), (2, "c2", "rev"), (3, "c3", "rev")] {
            let body = serde_json::json!({"text": "hi", "cook": cook});
            h.on_frame(send(&h, seq, "m1", id, body), &sous, &sam());
        }
        assert!(gate_entries(d.path()).is_empty(), "none reached the gate");
        let denied = Approval::DeniedBy { name: "Dan".into() };
        h.discard("m1", "c3", &sous).1.unwrap();
        h.admit("m1", &sous, &sam()).1.unwrap();
        // Admitted again, the one still waiting isn't entered twice.
        h.admit("m1", &sous, &sam()).1.unwrap();
        let rule = Approval::Rule {
            by: "Dan".into(),
            rule: "Sam's requests to app".into(),
        };
        let row = |kind: &str, a: Approval, id: &str| (kind.into(), a, format!("message:{id}"));
        assert_eq!(
            gate_entries(d.path()),
            [
                row("request", Approval::Pending, "c3"),
                row("denial", denied, "c3"),
                row("approval", rule, "c1"),
                row("request", Approval::Pending, "c2"),
            ]
        );
    }

    #[test]
    fn in_a_project_without_agents_a_message_waits_for_nobody_and_reaches_only_people() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        sous.agentless_for.set(usize::MAX);
        let mut h = host_room(d.path());
        h.room.auto_approve = false;
        let hi = serde_json::json!({"text": "hi"});
        // Someone not let in yet still waits for Admit, and goes on it.
        h.on_frame(send(&h, 1, "m1", "c1", hi.clone()), &sous, &sam());
        assert!(sous.agentless_posts.borrow().is_empty());
        h.admit("m1", &sous, &sam()).1.unwrap();
        h.on_frame(send(&h, 2, "m1", "c2", hi.clone()), &sous, &sam());
        assert_eq!(*sous.agentless_posts.borrow(), ["hi", "hi"]);
        // One that names an agent still asks the host.
        let named = serde_json::json!({"text": "hi", "cook": "app"});
        h.on_frame(send(&h, 3, "m1", "c3", named), &sous, &sam());
        assert_eq!(h.room.held.len(), 1);
        let rule = Approval::Rule {
            by: "Dan".into(),
            rule: "no agents are here, so it goes only to the project's people".into(),
        };
        let row = |kind: &str, a: Approval, id: &str| (kind.into(), a, format!("message:{id}"));
        assert_eq!(
            gate_entries(d.path()),
            [
                row("approval", rule.clone(), "c1"),
                row("approval", rule, "c2"),
                row("request", Approval::Pending, "c3"),
            ]
        );
        // The agents come between letting one through and sending it: no agent gets it.
        sous.agentless_for.set(2);
        h.on_frame(send(&h, 4, "m1", "c4", hi.clone()), &sous, &sam());
        assert_eq!(sous.agentless_posts.borrow().len(), 2);
        // From then on a message is for them, so it waits for the host.
        h.on_frame(send(&h, 5, "m1", "c5", hi), &sous, &sam());
        assert_eq!(h.room.held.len(), 2);
        assert!(sous.sent.borrow().is_empty() && sous.to_cook.borrow().is_empty());
    }

    #[test]
    fn a_room_that_lets_everyone_through_enters_each_automatic_approval() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        let hi = || serde_json::json!({"text": "hi"});
        h.on_frame(send(&h, 1, "m1", "c1", hi()), &sous, &sam());
        h.admit("m1", &sous, &sam()).1.unwrap();
        h.on_frame(send(&h, 2, "m1", "c2", hi()), &sous, &sam());
        let row = |id: &str| {
            let rule = Approval::Rule {
                by: "Dan".into(),
                rule: "everyone's requests in this project".into(),
            };
            ("approval".to_string(), rule, format!("message:{id}"))
        };
        assert_eq!(gate_entries(d.path()), [row("c1"), row("c2")]);
    }

    #[test]
    fn an_owners_steer_an_agent_at_yolo_takes_is_entered_in_the_audit_log() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        h.room.members[0].role = RoomRole::Owner;
        autonomy(d.path(), "app", crate::risk::Autonomy::Yolo);
        let told = steer(&mut h, 1, "s1", "app", &sous);
        assert!(matches!(told[..], [Ack::Answered { .. }]), "{told:?}");
        // One that has to wait is refused, so nothing was approved.
        let told = steer(&mut h, 2, "s2", "rev", &sous);
        assert!(matches!(told[..], [Ack::Refused { .. }]), "{told:?}");
        assert_eq!(sous.steered.borrow().len(), 1);
        let wrote = gate_entries(d.path());
        assert_eq!(wrote.len(), 1, "{wrote:?}");
        let yolo = Approval::Yolo { by: "host".into() };
        assert_eq!((wrote[0].0.as_str(), &wrote[0].1), ("approval", &yolo));
        let entry = crate::audit::read(d.path(), "P").unwrap().entries.remove(0);
        assert_eq!(
            entry.action,
            "Approved automatically: app is on YOLO (a steer)"
        );
        assert_eq!(entry.input, Some(crate::audit::hash("left")));
    }

    #[test]
    fn a_request_to_an_agent_at_yolo_goes_ahead_and_one_below_waits() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        autonomy(d.path(), "app", crate::risk::Autonomy::Yolo);
        autonomy(d.path(), "rev", crate::risk::Autonomy::Senior);
        let ask = |text: &str, cook: &str| serde_json::json!({"text": text, "cook": cook});
        let out = h.on_frame(
            send(&h, 1, "m1", "c1", ask("@app hi", "app")),
            &sous,
            &sam(),
        );
        assert!(matches!(&acks(&h, &out)[..], [Ack::Sent { .. }]));
        let out = h.on_frame(
            send(&h, 2, "m1", "c2", ask("@rev hi", "rev")),
            &sous,
            &sam(),
        );
        assert_eq!(acks(&h, &out), [Ack::Held { error: None }]);
        // An agent with no level of its own follows the host's, which is never YOLO.
        let out = h.on_frame(
            send(&h, 3, "m1", "c3", ask("@ops hi", "ops")),
            &sous,
            &sam(),
        );
        assert_eq!(acks(&h, &out), [Ack::Held { error: None }]);
        // The Concierge has no level of its own to set.
        let out = h.on_frame(
            send(&h, 4, "m1", "c4", serde_json::json!({"text": "hi"})),
            &sous,
            &sam(),
        );
        assert_eq!(acks(&h, &out), [Ack::Held { error: None }]);
        let to_cook: Vec<_> = (sous.to_cook.borrow().iter())
            .map(|(c, t, _)| (c.clone(), t.clone()))
            .collect();
        assert_eq!(to_cook, [("app".to_string(), "@app hi".to_string())]);
        assert!(sous.sent.borrow().is_empty());
        let held: Vec<_> = h.room.held.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(held, ["c2", "c3", "c4"]);
    }

    #[test]
    fn a_request_from_someone_an_agent_lets_through_goes_ahead_and_others_wait() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        let lets = |id: &str| crate::agent_autonomy::Setting {
            level: None,
            approves: vec![crate::agent_autonomy::Person {
                id: id.into(),
                name: "Sam".into(),
            }],
        };
        let defs = crate::risk::Definitions::default();
        let set = |cook: &str, s| {
            crate::agent_autonomy::set(d.path(), &defs, "P", cook, s, "host", false, 0).unwrap()
        };
        set("app", lets("m1"));
        set("rev", lets("someone-else"));
        // A saved level under the Concierge's name doesn't let a message to it through.
        autonomy(d.path(), "sous", crate::risk::Autonomy::Yolo);
        let ask = |text: &str, cook: &str| serde_json::json!({"text": text, "cook": cook});
        let out = h.on_frame(
            send(&h, 1, "m1", "c1", ask("@app hi", "app")),
            &sous,
            &sam(),
        );
        assert!(matches!(&acks(&h, &out)[..], [Ack::Sent { .. }]));
        let out = h.on_frame(
            send(&h, 2, "m1", "c2", ask("@rev hi", "rev")),
            &sous,
            &sam(),
        );
        assert_eq!(acks(&h, &out), [Ack::Held { error: None }]);
        let out = h.on_frame(send(&h, 3, "m1", "c3", ask("hi", "sous")), &sous, &sam());
        assert_eq!(acks(&h, &out), [Ack::Held { error: None }]);
        // A setting that can't be read lets nothing through.
        std::fs::write(d.path().join("agent-autonomy.json"), "not json").unwrap();
        let out = h.on_frame(
            send(&h, 4, "m1", "c4", ask("@app again", "app")),
            &sous,
            &sam(),
        );
        assert_eq!(acks(&h, &out), [Ack::Held { error: None }]);
        assert_eq!(sous.to_cook.borrow().len(), 1);
    }

    #[test]
    fn a_message_to_an_agent_at_yolo_goes_on_when_its_sender_is_admitted() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        h.room.auto_approve = false;
        autonomy(d.path(), "app", crate::risk::Autonomy::Yolo);
        let ask = |text: &str, cook: &str| serde_json::json!({"text": text, "cook": cook});
        h.on_frame(
            send(&h, 1, "m1", "c1", ask("@app hi", "app")),
            &sous,
            &sam(),
        );
        h.on_frame(
            send(&h, 2, "m1", "c2", ask("@rev hi", "rev")),
            &sous,
            &sam(),
        );
        assert_eq!(h.room.held.len(), 2, "both wait for Admit");
        let (out, result) = h.admit("m1", &sous, &sam());
        result.unwrap();
        let acked = acks(&h, &out);
        assert!(
            acked.iter().any(|a| matches!(a, Ack::Sent { .. })),
            "{acked:?}"
        );
        assert!(acked.contains(&Ack::Held { error: None }), "{acked:?}");
        let held: Vec<_> = h.room.held.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(held, ["c2"]);
        assert_eq!(sous.to_cook.borrow().len(), 1);
    }

    #[test]
    fn a_held_message_records_when_it_was_held_and_an_older_file_has_no_time() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        let before = crate::chat::now_ms();
        let ask = serde_json::json!({"text": "@app hi", "cook": "app"});
        let out = h.on_frame(send(&h, 1, "m1", "c1", ask), &sous, &sam());
        assert_eq!(acks(&h, &out), [Ack::Held { error: None }]);
        let at = h.room.held[0].held_at.expect("a time");
        assert!(before <= at && at <= crate::chat::now_ms(), "{before} {at}");
        // Kept with the room on the Mac, after a restart too.
        let saved = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert_eq!(saved.room.held[0].held_at, Some(at));
        // One held by an older Yoke reads without a time.
        let old: Held =
            serde_json::from_value(serde_json::json!({"member": "m1", "id": "c0", "text": "hi"}))
                .unwrap();
        assert_eq!(old.held_at, None);
        assert!(!serde_json::to_string(&old).unwrap().contains("held_at"));
    }

    /// Requests from other people to `cook`, the host's limit on them reached.
    const APP_FULL: &str = "app has taken 50 requests from other people today on Dan's own subscription. It takes more tomorrow, or when Dan raises or turns off the limit in Settings, under Autonomy.";

    fn ask_app(h: &mut HostRoom, seq: u64, id: &str, sous: &FakeSous) -> Vec<Ack> {
        let ask = serde_json::json!({"text": "@app hi", "cook": "app"});
        let out = h.on_frame(send(h, seq, "m1", id, ask), sous, &sam());
        acks(h, &out)
    }

    #[test]
    fn the_51st_invited_request_to_an_agent_in_a_day_waits_with_why_and_the_next_day_it_goes() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        limit_of(d.path(), 50, 0);
        for n in 1..=50 {
            let told = ask_app(&mut h, n, &format!("c{n}"), &sous);
            assert!(matches!(told[..], [Ack::Sent { .. }]), "{n}: {told:?}");
        }
        let told = ask_app(&mut h, 51, "c51", &sous);
        let held = Ack::Held {
            error: Some(APP_FULL.into()),
        };
        assert_eq!(told, [held]);
        assert_eq!(sous.to_cook.borrow().len(), 50);
        assert_eq!(h.room.held.len(), 1);
        // Another agent has a day of its own.
        let other = serde_json::json!({"text": "@rev hi", "cook": "rev"});
        let out = h.on_frame(send(&h, 52, "m1", "c52", other), &sous, &sam());
        assert!(matches!(acks(&h, &out)[..], [Ack::Sent { .. }]));
        // Each tick that finds it still full says nothing new, nor asks what runs the agent, and
        // the host's Approve says why.
        let reads = sous.backend_reads.get();
        assert!(h.release_passing(&sous).is_empty());
        assert_eq!(sous.backend_reads.get(), reads);
        let (out, done) = h.approve("m1", "c51", &sous);
        assert_eq!(done, Err(APP_FULL.to_string()));
        assert!(out.is_empty(), "{:?}", acks(&h, &out));
        assert_eq!(h.room.held.len(), 1);
        // It waits in the log, and was never approved automatically.
        let rows = gate_entries(d.path());
        let c51: Vec<_> = (rows.iter())
            .filter(|(_, _, link)| link == "message:c51")
            .map(|(kind, _, _)| kind.as_str())
            .collect();
        assert_eq!(c51, ["request"]);
        // The next day it goes on its own.
        *sous.day.borrow_mut() = Some("2026-12-21".into());
        let out = h.release_passing(&sous);
        assert!(matches!(acks(&h, &out)[..], [Ack::Sent { .. }]));
        assert!(h.room.held.is_empty());
        assert_eq!(sous.to_cook.borrow().len(), 52);
        assert!(matches!(
            ask_app(&mut h, 53, "c53", &sous)[..],
            [Ack::Sent { .. }]
        ));
    }

    #[test]
    fn an_approve_that_meets_the_limit_is_kept_and_the_request_goes_the_next_day() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        let one = crate::request_cap::Limit {
            per_day: Some(1),
            ..Default::default()
        };
        crate::request_cap::set(d.path(), "P", one, "Dan", 0).unwrap();
        assert_eq!(ask_app(&mut h, 1, "c1", &sous), [Ack::Held { error: None }]);
        h.approve("m1", "c1", &sous).1.unwrap();
        assert_eq!(ask_app(&mut h, 2, "c2", &sous), [Ack::Held { error: None }]);
        let (_, done) = h.approve("m1", "c2", &sous);
        assert!(done.is_err(), "the day's one request went: {done:?}");
        assert_eq!(sous.to_cook.borrow().len(), 1);
        // The next day the host's Approve still stands, after a restart too: it goes without
        // another press.
        let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
        *sous.day.borrow_mut() = Some("2026-12-21".into());
        let out = h.release_passing(&sous);
        assert!(
            matches!(acks(&h, &out)[..], [Ack::Sent { .. }]),
            "{:?}",
            acks(&h, &out)
        );
        assert!(h.room.held.is_empty());
        assert_eq!(sous.to_cook.borrow().len(), 2);
    }

    #[test]
    fn one_held_for_the_leads_day_goes_only_to_people_once_the_agents_are_gone() {
        for approved in [false, true] {
            let d = tempfile::tempdir().unwrap();
            let sous = FakeSous::default();
            let mut h = admitted(d.path(), &sous);
            h.room.auto_approve = !approved;
            limit_of(d.path(), 1, 0);
            let sams = Some(vec!["m1".to_string()]);
            let (desk, _) = crate::channels::add(d.path(), "P", "Desk", None, sams, "Dan").unwrap();
            for (n, id) in ["c1", "c2", "c3"].into_iter().enumerate() {
                let ask = serde_json::json!({"text": id, "channel": desk.id});
                h.on_frame(send(&h, n as u64 + 1, "m1", id, ask), &sous, &sam());
                if approved {
                    let _ = h.approve("m1", id, &sous);
                }
            }
            assert_eq!(sous.sent.take().len(), 1, "the day's one");
            assert!(h.room.held.iter().all(|x| x.capped.is_some()));
            h.cancel_send("m1", "c3", &sous).1.unwrap();
            // Opened to everyone meanwhile: it stays its people's.
            crate::channels::set_people(d.path(), "P", &desk.id, None, "Dan").unwrap();
            // Agents that come back at any moment never get it, and it waits if they already have.
            let saved = std::fs::read(&h.path).unwrap();
            for looks in 0..8 {
                std::fs::write(&h.path, &saved).unwrap();
                h = HostRoom::load(d.path(), "P").unwrap().unwrap();
                sous.agentless_for.set(looks);
                h.release_passing(&sous);
                assert!(sous.sent.borrow().is_empty(), "an agent got it");
                assert!(looks > 0 || h.room.held.len() == 1);
            }
            let before = sous.ids.borrow().len();
            std::fs::write(&h.path, &saved).unwrap();
            sous.agentless_for.set(usize::MAX);
            // Yoke quits as it goes, and it still goes once.
            sous.quits.set(Some(true));
            h = HostRoom::load(d.path(), "P").unwrap().unwrap();
            quits_in(|| h.release_passing(&sous));
            h = HostRoom::load(d.path(), "P").unwrap().unwrap();
            let out = h.release_passing(&sous);
            assert!(matches!(acks(&h, &out)[..], [Ack::Sent { .. }]));
            assert!(h.release_passing(&sous).is_empty() && h.room.held.is_empty());
            assert_eq!(sous.ids.borrow().len(), before + 1);
            let id = sous.ids.borrow()[before].clone();
            let line = Event::Cancelled {
                id: id.clone(),
                at: 1,
                deleted: false,
            };
            let chat = crate::chat::Threads::new(d.path());
            chat.add_from_server("P", &[line]).unwrap();
            assert!(h.hidden_from("m2").unwrap().contains(&id));
            assert!(!h.hidden_from("m1").unwrap().contains(&id));
        }
    }

    #[test]
    fn the_limit_picked_in_settings_is_the_one_that_applies() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let two = crate::request_cap::Limit {
            per_day: Some(2),
            ..Default::default()
        };
        crate::request_cap::set(d.path(), "P", two, "Dan", 0).unwrap();
        assert!(matches!(
            ask_app(&mut h, 1, "c1", &sous)[..],
            [Ack::Sent { .. }]
        ));
        assert!(matches!(
            ask_app(&mut h, 2, "c2", &sous)[..],
            [Ack::Sent { .. }]
        ));
        let error = Some("app has taken 2 requests from other people today on Dan's own subscription. It takes more tomorrow, or when Dan raises or turns off the limit in Settings, under Autonomy.".into());
        assert_eq!(ask_app(&mut h, 3, "c3", &sous), [Ack::Held { error }]);
        // Raised, it goes at the next tick.
        let three = crate::request_cap::Limit {
            per_day: Some(3),
            ..Default::default()
        };
        crate::request_cap::set(d.path(), "P", three, "Dan", 1).unwrap();
        let out = h.release_passing(&sous);
        assert!(matches!(acks(&h, &out)[..], [Ack::Sent { .. }]));
        assert_eq!(sous.to_cook.borrow().len(), 3);
    }

    #[test]
    fn the_hosts_own_messages_never_count() {
        let dir = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(dir.path());
        let one = crate::request_cap::Limit {
            per_day: Some(1),
            ..Default::default()
        };
        crate::request_cap::set(dir.path(), "P", one, "Dan", 0).unwrap();
        let hello = Frame {
            v: 1,
            seq: Some(0),
            kind: "hello".into(),
            member: Some("user_host".into()),
            ..Frame::default()
        };
        h.on_frame(hello, &sous, &sam());
        let share = "a".repeat(32);
        let key = shared_task(dir.path(), &share);
        for (seq, id) in [(1, "reply-0000000001"), (2, "reply-0000000002")] {
            let reply = share_reply(seq, "user_host", &share, id, &key, "Mine");
            h.on_frame(reply, &sous, &sam());
        }
        assert_eq!(sous.sent.borrow().len(), 2);
        // The invited person's first request of the day still has its one.
        h.admit("m1", &sous, &sam()).1.unwrap();
        assert!(matches!(
            ask_app(&mut h, 3, "c1", &sous)[..],
            [Ack::Sent { .. }]
        ));
        assert!(matches!(
            ask_app(&mut h, 4, "c2", &sous)[..],
            [Ack::Held { error: Some(_) }]
        ));
    }

    #[test]
    fn a_count_that_cant_be_read_holds_the_request_and_says_so() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        limit_of(d.path(), 50, 0);
        std::fs::write(d.path().join("request-counts.json"), "not json").unwrap();
        let error = Some("Yoke couldn't check how many requests from other people app took today, so this one waits. It goes once Yoke can check.".into());
        assert_eq!(ask_app(&mut h, 1, "c1", &sous), [Ack::Held { error }]);
        assert!(sous.to_cook.borrow().is_empty());
    }

    #[test]
    fn an_agent_known_not_to_run_on_a_subscription_has_no_limit() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let one = crate::request_cap::Limit {
            per_day: Some(1),
            ..Default::default()
        };
        crate::request_cap::set(d.path(), "P", one, "Dan", 0).unwrap();
        (sous.backends.borrow_mut()).insert("app".into(), "grok".into());
        assert!(matches!(
            ask_app(&mut h, 1, "c1", &sous)[..],
            [Ack::Sent { .. }]
        ));
        assert!(matches!(
            ask_app(&mut h, 2, "c2", &sous)[..],
            [Ack::Sent { .. }]
        ));
        // Claude and Codex agents, and ones whose runtime isn't known, are counted.
        (sous.backends.borrow_mut()).insert("app".into(), "codex".into());
        let ask = serde_json::json!({"text": "hi"});
        let out = h.on_frame(send(&h, 3, "m1", "c3", ask.clone()), &sous, &sam());
        assert!(
            matches!(acks(&h, &out)[..], [Ack::Sent { .. }]),
            "the Concierge's first"
        );
        let out = h.on_frame(send(&h, 4, "m1", "c4", ask), &sous, &sam());
        assert!(matches!(acks(&h, &out)[..], [Ack::Held { error: Some(_) }]));
    }

    #[test]
    fn an_owners_steer_past_the_limit_is_refused_with_why() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        h.room.members[0].role = RoomRole::Owner;
        autonomy(d.path(), "app", crate::risk::Autonomy::Yolo);
        let one = crate::request_cap::Limit {
            per_day: Some(1),
            ..Default::default()
        };
        crate::request_cap::set(d.path(), "P", one, "Dan", 0).unwrap();
        assert!(matches!(
            steer(&mut h, 1, "s1", "app", &sous)[..],
            [Ack::Answered { .. }]
        ));
        let told = steer(&mut h, 2, "s2", "app", &sous);
        let error = "app has taken 1 request from other people today on Dan's own subscription. It takes more tomorrow, or when Dan raises or turns off the limit in Settings, under Autonomy.";
        assert_eq!(
            told,
            [Ack::Refused {
                error: error.into()
            }]
        );
        assert_eq!(sous.steered.borrow().len(), 1);
    }

    #[test]
    fn a_steer_that_never_went_gives_back_its_place_in_the_day() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.members[0].role = RoomRole::Owner;
        limit_of(d.path(), 1, 0);
        let refused = |why: &str| [Ack::Refused { error: why.into() }];
        for (seq, id) in [(1, "s1"), (2, "s2")] {
            assert_eq!(steer(&mut h, seq, id, "rev", &sous), refused("rev left"));
        }
        // One that may have gone stays counted.
        assert_eq!(
            steer(&mut h, 3, "s3", "dragon", &sous),
            refused("no answer")
        );
        let told = steer(&mut h, 4, "s4", "dragon", &sous);
        assert!(
            matches!(&told[..], [Ack::Refused { error }] if error.starts_with("dragon has taken 1 request")),
            "{told:?}"
        );
    }

    #[test]
    fn a_held_ack_with_a_reason_reads_on_a_guest_that_knows_none() {
        #[derive(Deserialize)]
        #[serde(rename_all = "snake_case", tag = "status")]
        enum OldAck {
            Held,
        }
        let held = Ack::Held {
            error: Some("why".into()),
        };
        let json = serde_json::to_value(&held).unwrap();
        assert_eq!(json, serde_json::json!({"status": "held", "error": "why"}));
        assert!(matches!(
            serde_json::from_value::<OldAck>(json).unwrap(),
            OldAck::Held
        ));
        let old: Ack = serde_json::from_value(serde_json::json!({"status": "held"})).unwrap();
        assert_eq!(old, Ack::Held { error: None });
    }

    /// `app`'s limit of 1 reached, as `m1` is told.
    const APP_FULL_AT_ONE: &str = "app has taken 1 request from other people today on Dan's own subscription. It takes more tomorrow, or when Dan raises or turns off the limit in Settings, under Autonomy.";

    fn limit_of(dir: &Path, n: u32, expect: usize) {
        let limit = crate::request_cap::Limit {
            per_day: Some(n),
            ..Default::default()
        };
        crate::request_cap::set(dir, "P", limit, "Dan", expect).unwrap();
    }

    #[test]
    fn a_request_whose_entry_cant_be_written_gives_back_its_place_in_the_day() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        limit_of(d.path(), 2, 0);
        assert!(matches!(
            ask_app(&mut h, 1, "c1", &sous)[..],
            [Ack::Sent { .. }]
        ));
        // A file where the log's folder goes: no entry can be written.
        let (audit, aside) = (d.path().join("audit"), d.path().join("aside"));
        std::fs::rename(&audit, &aside).unwrap();
        std::fs::write(&audit, "").unwrap();
        let refused = Ack::Refused {
            error: NOT_LOGGED.into(),
        };
        assert_eq!(ask_app(&mut h, 2, "c2", &sous), [refused]);
        std::fs::remove_file(&audit).unwrap();
        std::fs::rename(&aside, &audit).unwrap();
        assert!(matches!(
            ask_app(&mut h, 3, "c3", &sous)[..],
            [Ack::Sent { .. }]
        ));
        let error = Some("app has taken 2 requests from other people today on Dan's own subscription. It takes more tomorrow, or when Dan raises or turns off the limit in Settings, under Autonomy.".into());
        assert_eq!(ask_app(&mut h, 4, "c4", &sous), [Ack::Held { error }]);
    }

    #[test]
    fn a_held_request_no_longer_full_drops_its_reason_even_when_its_approval_cant_be_entered() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        limit_of(d.path(), 1, 0);
        assert!(matches!(
            ask_app(&mut h, 1, "c1", &sous)[..],
            [Ack::Sent { .. }]
        ));
        assert!(matches!(
            ask_app(&mut h, 2, "c2", &sous)[..],
            [Ack::Held { error: Some(_) }]
        ));
        let (audit, aside) = (d.path().join("audit"), d.path().join("aside"));
        std::fs::rename(&audit, &aside).unwrap();
        std::fs::write(&audit, "").unwrap();
        *sous.day.borrow_mut() = Some("2026-12-21".into());
        assert!(h.release_passing(&sous).is_empty());
        assert_eq!(h.room.held.len(), 1);
        assert_eq!(h.room.held[0].capped, None);
    }

    #[test]
    fn with_no_limit_set_no_request_is_held_or_counted_however_many_and_whatever_the_count_file() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        for n in 1..=120 {
            let told = ask_app(&mut h, n, &format!("c{n}"), &sous);
            assert!(matches!(told[..], [Ack::Sent { .. }]), "{n}: {told:?}");
        }
        assert_eq!(sous.backend_reads.get(), 0);
        assert!(!d.path().join("request-counts.json").exists());
        std::fs::write(d.path().join("request-counts.json"), "not json").unwrap();
        let told = ask_app(&mut h, 121, "c121", &sous);
        assert!(matches!(told[..], [Ack::Sent { .. }]), "{told:?}");
        assert!(h.room.held.is_empty());
        assert_eq!(sous.to_cook.borrow().len(), 121);
    }

    #[test]
    fn approving_an_owners_offered_agent_never_counts_against_the_limit() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.members[0].role = RoomRole::Owner;
        limit_of(d.path(), 1, 0);
        // A count that can't be read would hold any request it counts.
        std::fs::write(d.path().join("request-counts.json"), "not json").unwrap();
        h.hold_offer("m1", "o1", &RoomKey::random(), "helper", "claude", None)
            .unwrap();
        let (out, done) = h.approve("m1", "o1", &sous);
        done.unwrap();
        assert!(h.room.held.is_empty(), "the offer went: {:?}", h.room.held);
        assert!(
            !acks(&h, &out)
                .iter()
                .any(|a| matches!(a, Ack::Held { error: Some(_) })),
            "{:?}",
            acks(&h, &out)
        );
    }

    #[test]
    fn a_request_counts_against_the_limit_for_the_role_its_sender_has_now() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let by_role = crate::request_cap::Limit {
            admins: Some(2),
            collaborators: Some(1),
            ..Default::default()
        };
        crate::request_cap::set(d.path(), "P", by_role, "Dan", 0).unwrap();
        h.room.members[0].role = RoomRole::Owner;
        for n in 1..=2 {
            let told = ask_app(&mut h, n, &format!("c{n}"), &sous);
            assert!(matches!(told[..], [Ack::Sent { .. }]), "{n}: {told:?}");
        }
        let error = Some("app has taken 2 requests from Admins today on Dan's own subscription. It takes more tomorrow, or when Dan raises or turns off the limit in Settings, under Autonomy.".into());
        assert_eq!(ask_app(&mut h, 3, "c3", &sous), [Ack::Held { error }]);
        // Made a Collaborator, their waiting request is the first of that day's one.
        h.room.members[0].role = RoomRole::Collaborator;
        let out = h.release_passing(&sous);
        assert!(matches!(acks(&h, &out)[..], [Ack::Sent { .. }]));
        let told = ask_app(&mut h, 4, "c4", &sous);
        assert!(
            matches!(&told[..], [Ack::Held { error: Some(e) }] if e.contains("1 request from Collaborators")),
            "{told:?}"
        );
        // A lead has no limit here, so theirs goes.
        h.room.members[0].role = RoomRole::Lead;
        let out = h.release_passing(&sous);
        assert!(matches!(acks(&h, &out)[..], [Ack::Sent { .. }]));
    }

    #[test]
    fn a_request_that_didnt_go_gives_back_only_the_counts_it_raised() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let changes = std::cell::Cell::new(0);
        let limit_collaborators = |collaborators| {
            let limit = crate::request_cap::Limit {
                per_day: Some(10),
                collaborators,
                ..Default::default()
            };
            crate::request_cap::set(d.path(), "P", limit, "Dan", changes.get()).unwrap();
            changes.set(changes.get() + 1);
        };
        let full = || {
            let role = RoomRole::Collaborator;
            crate::request_cap::full(d.path(), "P", "app", role, "2026-12-20")
        };
        // Refused before it is sent, as the audit log can't be written.
        let refused = |h: &mut HostRoom, n, id| {
            let (audit, aside) = (d.path().join("audit"), d.path().join("aside"));
            std::fs::rename(&audit, &aside).unwrap();
            std::fs::write(&audit, "").unwrap();
            let error = NOT_LOGGED.into();
            assert_eq!(ask_app(h, n, id, &sous), [Ack::Refused { error }]);
            std::fs::remove_file(&audit).unwrap();
            std::fs::rename(&aside, &audit).unwrap();
        };
        limit_collaborators(Some(1));
        let told = ask_app(&mut h, 1, "c1", &sous);
        assert!(matches!(told[..], [Ack::Sent { .. }]), "{told:?}");
        // Counted with everyone's only, while Collaborators have no limit of their own.
        limit_collaborators(None);
        refused(&mut h, 2, "c2");
        limit_collaborators(Some(1));
        assert!(full(), "their one request of the day still counts");
        // Counted with Collaborators' too, so their count gets it back.
        limit_collaborators(Some(2));
        refused(&mut h, 3, "c3");
        let told = ask_app(&mut h, 4, "c4", &sous);
        assert!(matches!(told[..], [Ack::Sent { .. }]), "{told:?}");
        assert!(full());
    }

    #[test]
    fn a_held_request_names_the_limit_its_senders_new_role_is_at() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let by_role = crate::request_cap::Limit {
            admins: Some(1),
            collaborators: Some(1),
            ..Default::default()
        };
        crate::request_cap::set(d.path(), "P", by_role, "Dan", 0).unwrap();
        for (n, role) in [(1, RoomRole::Collaborator), (2, RoomRole::Owner)] {
            h.room.members[0].role = role;
            let told = ask_app(&mut h, n, &format!("c{n}"), &sous);
            assert!(matches!(told[..], [Ack::Sent { .. }]), "{n}: {told:?}");
        }
        let told = ask_app(&mut h, 3, "c3", &sous);
        assert!(
            matches!(&told[..], [Ack::Held { error: Some(e) }] if e.contains("1 request from Admins")),
            "{told:?}"
        );
        h.room.links.push(SecretLink {
            id: "l1".into(),
            role: RoomRole::Collaborator,
            secret: "s".into(),
            created: 0,
            expires: None,
            lasts: None,
            by: None,
            by_role: None,
        });
        // They open the host's Collaborator link.
        let moved = r#"{"v":1,"seq":4,"from":"relay","type":"member","body":"","member":"m1","name":"Sam","role":"collaborator","invite":"l1","admitted":true,"by":"reusable"}"#;
        let out = h.on_frame(relay_frame(moved), &sous, &sam());
        let error = Some("app has taken 1 request from Collaborators today on Dan's own subscription. It takes more tomorrow, or when Dan raises or turns off the limit in Settings, under Autonomy.".to_string());
        assert_eq!(
            acks(&h, &out),
            [Ack::Held {
                error: error.clone()
            }]
        );
        let saved = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert_eq!(saved.room.held[0].capped, error);
        assert!(h.release_passing(&sous).is_empty(), "told once");
        // With no frame of theirs, the periodic check tells them.
        h.room.members[0].role = RoomRole::Owner;
        let out = h.release_passing(&sous);
        assert!(
            matches!(&acks(&h, &out)[..], [Ack::Held { error: Some(e) }] if e.contains("1 request from Admins"))
        );
        assert_eq!(sous.to_cook.borrow().len(), 2);
    }

    #[test]
    fn a_request_held_at_the_limit_goes_once_the_limit_is_turned_off() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        limit_of(d.path(), 1, 0);
        assert!(matches!(
            ask_app(&mut h, 1, "c1", &sous)[..],
            [Ack::Sent { .. }]
        ));
        let held = Ack::Held {
            error: Some(APP_FULL_AT_ONE.into()),
        };
        assert_eq!(ask_app(&mut h, 2, "c2", &sous), [held]);
        assert!(h.release_passing(&sous).is_empty(), "still full");
        let off = crate::request_cap::Limit {
            per_day: None,
            ..Default::default()
        };
        crate::request_cap::set(d.path(), "P", off, "Dan", 1).unwrap();
        let out = h.release_passing(&sous);
        assert!(
            matches!(acks(&h, &out)[..], [Ack::Sent { .. }]),
            "{:?}",
            acks(&h, &out)
        );
        assert!(h.room.held.is_empty());
        assert_eq!(sous.to_cook.borrow().len(), 2);
    }

    #[test]
    fn a_limit_that_cant_be_read_holds_the_request_and_says_so() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        std::fs::create_dir_all(d.path().join("request-cap")).unwrap();
        std::fs::write(d.path().join("request-cap/P.json"), "not json").unwrap();
        let error = Some("Yoke couldn't check how many requests from other people app took today, so this one waits. It goes once Yoke can check.".into());
        assert_eq!(ask_app(&mut h, 1, "c1", &sous), [Ack::Held { error }]);
        assert!(sous.to_cook.borrow().is_empty());
    }

    #[test]
    fn an_approve_that_cant_be_entered_gives_back_its_place_each_time() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        limit_of(d.path(), 1, 0);
        assert_eq!(ask_app(&mut h, 1, "c1", &sous), [Ack::Held { error: None }]);
        let (audit, aside) = (d.path().join("audit"), d.path().join("aside"));
        std::fs::rename(&audit, &aside).unwrap();
        std::fs::write(&audit, "").unwrap();
        for _ in 0..3 {
            let (_, done) = h.approve("m1", "c1", &sous);
            assert_eq!(done.unwrap_err(), APPROVAL_NOT_LOGGED);
        }
        std::fs::remove_file(&audit).unwrap();
        std::fs::rename(&aside, &audit).unwrap();
        let (out, done) = h.approve("m1", "c1", &sous);
        done.unwrap();
        assert!(matches!(acks(&h, &out)[..], [Ack::Sent { .. }]));
    }

    #[test]
    fn a_held_request_sent_again_or_its_sender_let_in_again_still_says_why_it_waits() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        limit_of(d.path(), 1, 0);
        assert!(matches!(
            ask_app(&mut h, 1, "c1", &sous)[..],
            [Ack::Sent { .. }]
        ));
        let why = Ack::Held {
            error: Some(APP_FULL_AT_ONE.into()),
        };
        assert_eq!(ask_app(&mut h, 2, "c2", &sous), std::slice::from_ref(&why));
        // Their Yoke sends it again, as after a reconnect.
        assert_eq!(ask_app(&mut h, 3, "c2", &sous), std::slice::from_ref(&why));
        // Let in again after asking for the key again.
        let (out, done) = h.admit("m1", &sous, &sam());
        done.unwrap();
        assert_eq!(acks(&h, &out), [why]);
    }

    /// Runs `f`, in which Yoke quits.
    pub(crate) fn quits_in<T>(f: impl FnOnce() -> T) {
        let quit = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f));
        assert!(quit.is_err(), "it never quit");
    }

    #[test]
    fn a_request_that_couldnt_go_gives_back_its_place_once_though_yoke_quits_before_saving() {
        for approved in [false, true] {
            let d = tempfile::tempdir().unwrap();
            let sous = FakeSous::default();
            let mut h = admitted(d.path(), &sous);
            limit_of(d.path(), 2, 0);
            let take = || {
                let (role, day) = (RoomRole::Collaborator, sous.today());
                crate::request_cap::take(d.path(), "P", "gone", role, &day).unwrap()
            };
            // Someone else's, which stays counted.
            assert!(!is_full(&take()));
            h.room.auto_approve = !approved;
            let f = send(
                &h,
                1,
                "m1",
                "c1",
                serde_json::json!({"text": "hi", "cook": "gone"}),
            );
            if approved {
                h.on_frame(f.clone(), &sous, &sam());
            }
            // Once it is on its way, a folder where the room's file goes: it can't be saved.
            let (file, aside) = (path(d.path(), "P"), d.path().join("aside"));
            let (from, to) = (file.clone(), aside.clone());
            *sous.sending.borrow_mut() = Some(Box::new(move || {
                std::fs::rename(&from, &to).unwrap();
                std::fs::create_dir(&from).unwrap();
            }));
            let go = |h: &mut HostRoom| match approved {
                true => h.approve("m1", "c1", &sous).0,
                false => h.on_frame(f.clone(), &sous, &sam()),
            };
            let out = go(&mut h);
            assert!(matches!(acks(&h, &out)[..], [Ack::Refused { .. }]));
            *sous.sending.borrow_mut() = None;
            std::fs::remove_dir(&file).unwrap();
            std::fs::rename(&aside, &file).unwrap();
            let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
            assert_eq!(h.room.going.len(), 1);
            go(&mut h);
            let left = (0..3).take_while(|_| !is_full(&take())).count();
            assert_eq!(left, 1, "approved {approved}");
        }
    }

    #[test]
    fn a_request_the_relay_brings_again_after_yoke_quit_sending_it_goes_once() {
        for saved in [true, false] {
            let d = tempfile::tempdir().unwrap();
            let sous = FakeSous::default();
            let mut h = admitted(d.path(), &sous);
            let frame =
                |h: &HostRoom, seq| send(h, seq, "m1", "c1", serde_json::json!({"text": "hi"}));
            let f = frame(&h, 1);
            sous.quits.set(Some(saved));
            quits_in(|| h.on_frame(f.clone(), &sous, &sam()));
            assert_eq!(sous.sent.borrow().len(), usize::from(saved));
            let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
            let out = h.on_frame(f, &sous, &sam());
            let id = sous.ids.borrow()[0].clone();
            assert_eq!(acks(&h, &out), [Ack::Sent { message: id }]);
            assert_eq!(sous.sent.borrow().len(), 1);
            assert!(h.room.going.is_empty());
        }
    }

    #[test]
    fn a_request_the_host_approved_as_yoke_quit_is_still_there_and_goes_once() {
        for saved in [true, false] {
            let d = tempfile::tempdir().unwrap();
            let sous = FakeSous::default();
            let mut h = admitted(d.path(), &sous);
            h.room.auto_approve = false;
            let f = send(&h, 1, "m1", "c1", serde_json::json!({"text": "hi"}));
            h.on_frame(f, &sous, &sam());
            assert_eq!(h.room.held.len(), 1);
            sous.quits.set(Some(saved));
            quits_in(|| h.approve("m1", "c1", &sous));
            let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
            assert_eq!(h.room.held.len(), 1);
            h.approve("m1", "c1", &sous).1.unwrap();
            assert_eq!(sous.sent.borrow().len(), 1);
            assert!(h.room.held.is_empty() && h.room.going.is_empty());
        }
    }

    #[test]
    fn a_request_that_went_as_yoke_quit_can_no_longer_be_denied_or_dropped_unsent() {
        for act in ["deny", "cancel", "tick"] {
            let d = tempfile::tempdir().unwrap();
            let sous = FakeSous::default();
            let mut h = admitted(d.path(), &sous);
            h.room.auto_approve = false;
            let f = send(&h, 1, "m1", "c1", serde_json::json!({"text": "hi"}));
            h.on_frame(f, &sous, &sam());
            sous.quits.set(Some(true));
            quits_in(|| h.approve("m1", "c1", &sous));
            let message = sous.ids.borrow()[0].clone();
            let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
            let out = match act {
                "deny" => {
                    let (out, denied) = h.discard("m1", "c1", &sous);
                    assert_eq!(denied.unwrap_err(), NO_LONGER_WAITING);
                    out
                }
                "cancel" => {
                    let (out, done) = h.cancel_send("m1", "c1", &sous);
                    assert_eq!(done, Ok(Answer::Cancelled));
                    // The agent has it, so it is told.
                    let told = [(message.clone(), "m1".to_string())];
                    assert_eq!(*sous.cancelled.borrow(), told);
                    out
                }
                _ => h.release_passing(&sous),
            };
            assert_eq!(acks(&h, &out), [Ack::Sent { message }], "{act}");
            assert!(h.room.held.is_empty(), "{act}");
            assert_eq!(sous.sent.borrow().len(), 1, "{act}");
        }
    }

    #[test]
    fn a_request_that_couldn_t_go_after_yoke_quit_is_said_not_sent() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let f = send(&h, 1, "m1", "c1", serde_json::json!({"text": "hi"}));
        sous.quits.set(Some(true));
        quits_in(|| h.on_frame(f.clone(), &sous, &sam()));
        sous.refused.set(true);
        let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
        let out = h.on_frame(f, &sous, &sam());
        let error = "The owner's Yoke couldn't send this message. Try again.".into();
        assert_eq!(acks(&h, &out), [Ack::Refused { error }]);
        assert_eq!(sous.sent.borrow().len(), 1);
    }

    #[test]
    fn a_request_yoke_quit_while_sending_counts_once_against_its_day_and_not_at_all_unsent() {
        // Whether the thread had it before Yoke quit, whether it couldn't go after, and how many
        // of the day's requests it takes.
        let cases = [(true, false, 1), (false, false, 1), (true, true, 0)];
        for (approved, (saved, refused, counted)) in [false, true]
            .into_iter()
            .flat_map(|a| cases.map(|c| (a, c)))
        {
            let case = format!("approved {approved}, saved {saved}, refused {refused}");
            let d = tempfile::tempdir().unwrap();
            let sous = FakeSous::default();
            (sous.backends.borrow_mut()).insert("sous".into(), "claude".into());
            let mut h = admitted(d.path(), &sous);
            limit_of(d.path(), 2, 0);
            h.room.auto_approve = !approved;
            let f = send(&h, 1, "m1", "c1", serde_json::json!({"text": "hi"}));
            if approved {
                h.on_frame(f.clone(), &sous, &sam());
            }
            sous.quits.set(Some(saved));
            match approved {
                true => quits_in(|| h.approve("m1", "c1", &sous)),
                false => quits_in(|| h.on_frame(f.clone(), &sous, &sam())),
            }
            sous.refused.set(refused);
            let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
            let out = match approved {
                true => h.approve("m1", "c1", &sous).0,
                false => h.on_frame(f, &sous, &sam()),
            };
            let told = acks(&h, &out);
            match refused {
                true => assert!(
                    matches!(told[..], [Ack::Refused { .. }]),
                    "{case}: {told:?}"
                ),
                false => assert!(matches!(told[..], [Ack::Sent { .. }]), "{case}: {told:?}"),
            }
            assert_eq!(sous.sent.borrow().len(), 1, "{case}");
            // How many more of the day's two go.
            let role = RoomRole::Collaborator;
            let left = (0..3)
                .take_while(|_| {
                    let took = crate::request_cap::take(d.path(), "P", "sous", role, &sous.today());
                    !is_full(&took.unwrap())
                })
                .count();
            assert_eq!(left, 2 - counted, "{case}");
        }
    }

    #[test]
    fn a_request_still_saved_after_yoke_quit_keeps_its_place_until_it_goes_or_cant() {
        let role = RoomRole::Collaborator;
        for (approved, refused, removed) in [
            (false, false, false),
            (false, true, false),
            (false, true, true),
            (true, false, false),
            (true, true, false),
        ] {
            let case = format!("approved {approved}, refused {refused}, removed {removed}");
            let d = tempfile::tempdir().unwrap();
            let sous = FakeSous::default();
            (sous.backends.borrow_mut()).insert("sous".into(), "claude".into());
            let mut h = admitted(d.path(), &sous);
            limit_of(d.path(), 1, 0);
            h.room.auto_approve = !approved;
            let f = send(&h, 1, "m1", "c1", serde_json::json!({"text": "hi"}));
            if approved {
                h.on_frame(f.clone(), &sous, &sam());
            }
            sous.quits.set(Some(true));
            match approved {
                true => quits_in(|| h.approve("m1", "c1", &sous)),
                false => quits_in(|| h.on_frame(f.clone(), &sous, &sam())),
            }
            sous.saved.set(true);
            let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
            if removed {
                h.drop_member("m1");
            } else {
                let out = match approved {
                    true => h.approve("m1", "c1", &sous).0,
                    false => h.on_frame(f, &sous, &sam()),
                };
                assert!(matches!(acks(&h, &out)[..], [Ack::Sent { .. }]), "{case}");
            }
            let full = || crate::request_cap::full(d.path(), "P", "sous", role, &sous.today());
            assert!(h.release_passing(&sous).is_empty(), "{case}");
            assert!(full(), "{case}: it may go yet");
            // Yoke starts again before the thread has settled it.
            h.persist();
            let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
            sous.saved.set(false);
            sous.refused.set(refused);
            assert!(h.release_passing(&sous).is_empty(), "{case}");
            assert_eq!(full(), !refused, "{case}");
            assert!(removed || h.room.going.is_empty(), "{case}");
            // Another request takes the place: it is given back once.
            let _ = crate::request_cap::take(d.path(), "P", "sous", role, &sous.today());
            h.release_passing(&sous);
            assert!(full(), "{case}: given back twice");
        }
    }

    #[test]
    fn a_request_cancelled_before_it_went_and_brought_again_gives_back_its_place() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        (sous.backends.borrow_mut()).insert("sous".into(), "claude".into());
        let mut h = admitted(d.path(), &sous);
        limit_of(d.path(), 1, 0);
        let f = send(&h, 1, "m1", "c1", serde_json::json!({"text": "hi"}));
        sous.quits.set(Some(true));
        quits_in(|| h.on_frame(f.clone(), &sous, &sam()));
        sous.cancelled_unsent.set(true);
        let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
        let out = h.on_frame(f, &sous, &sam());
        assert!(matches!(acks(&h, &out)[..], [Ack::Sent { .. }]));
        let role = RoomRole::Collaborator;
        let day = sous.today();
        assert!(!crate::request_cap::full(d.path(), "P", "sous", role, &day));
        assert!(h.room.going.is_empty());
    }

    #[test]
    fn a_place_is_given_back_only_once_the_room_is_saved_without_it() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        (sous.backends.borrow_mut()).insert("sous".into(), "claude".into());
        let mut h = admitted(d.path(), &sous);
        limit_of(d.path(), 1, 0);
        let f = send(&h, 1, "m1", "c1", serde_json::json!({"text": "hi"}));
        sous.quits.set(Some(true));
        quits_in(|| h.on_frame(f.clone(), &sous, &sam()));
        let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
        sous.refused.set(true);
        let role = RoomRole::Collaborator;
        let full = || crate::request_cap::full(d.path(), "P", "sous", role, &sous.today());
        let path = std::mem::replace(&mut h.path, d.path().join("request-cap/P.json/no"));
        h.release_passing(&sous);
        // Nor when the relay brings it again and its sender is told.
        let out = h.on_frame(f, &sous, &sam());
        assert!(matches!(acks(&h, &out)[..], [Ack::Refused { .. }]));
        assert!(full(), "the room on disk still holds it");
        h.path = path;
        h.release_passing(&sous);
        assert!(!full());
    }

    #[test]
    fn a_request_that_failed_and_is_sent_again_goes() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        *sous.fail.borrow_mut() = Some("The swarm didn't answer.".into());
        let hi = serde_json::json!({"text": "hi"});
        let f = send(&h, 1, "m1", "c1", hi.clone());
        let out = h.on_frame(f, &sous, &sam());
        assert!(matches!(acks(&h, &out)[..], [Ack::Failed { .. }]));
        assert!(h.room.going.is_empty());
        *sous.fail.borrow_mut() = None;
        let f = send(&h, 2, "m1", "c2", hi);
        h.on_frame(f, &sous, &sam());
        assert_eq!(sous.sent.borrow().len(), 1);
    }

    #[test]
    fn a_held_request_that_now_waits_for_approve_drops_its_reason_the_next_day() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        autonomy(d.path(), "app", crate::risk::Autonomy::Yolo);
        limit_of(d.path(), 1, 0);
        assert!(matches!(
            ask_app(&mut h, 1, "c1", &sous)[..],
            [Ack::Sent { .. }]
        ));
        assert!(matches!(
            ask_app(&mut h, 2, "c2", &sous)[..],
            [Ack::Held { error: Some(_) }]
        ));
        // The host takes app off YOLO; the next day it waits for their Approve, not the limit.
        let senior = crate::agent_autonomy::Setting {
            level: Some(crate::risk::Autonomy::Senior),
            approves: Vec::new(),
        };
        let defs = crate::risk::Definitions::default();
        crate::agent_autonomy::set(d.path(), &defs, "P", "app", senior, "host", false, 1).unwrap();
        assert!(h.release_passing(&sous).is_empty(), "still full today");
        *sous.day.borrow_mut() = Some("2026-12-21".into());
        let out = h.release_passing(&sous);
        assert_eq!(acks(&h, &out), [Ack::Held { error: None }]);
        assert_eq!(h.room.held[0].capped, None);
        let saved = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert_eq!(saved.room.held[0].capped, None);
        assert!(h.release_passing(&sous).is_empty(), "once only");
    }

    #[test]
    fn a_message_held_before_the_agent_was_at_yolo_goes_once_it_is() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        let ask = serde_json::json!({"text": "@app hi", "cook": "app"});
        let out = h.on_frame(send(&h, 1, "m1", "c1", ask), &sous, &sam());
        assert_eq!(acks(&h, &out), [Ack::Held { error: None }]);
        assert!(h.release_passing(&sous).is_empty(), "still waits");
        assert_eq!(h.room.held.len(), 1);
        // Turned on after it was held, as by a host whose older Yoke held it.
        autonomy(d.path(), "app", crate::risk::Autonomy::Yolo);
        let out = h.release_passing(&sous);
        let acked = acks(&h, &out);
        assert!(
            acked.iter().any(|a| matches!(a, Ack::Sent { .. })),
            "{acked:?}"
        );
        assert!(h.room.held.is_empty());
        assert_eq!(sous.to_cook.borrow().len(), 1);
        let saved = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert!(saved.room.held.is_empty());
        // Once only.
        assert!(h.release_passing(&sous).is_empty());
        assert_eq!(sous.to_cook.borrow().len(), 1);
    }

    #[test]
    fn a_held_message_from_someone_not_let_in_or_a_viewer_still_waits() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        h.room.auto_approve = false;
        autonomy(d.path(), "app", crate::risk::Autonomy::Yolo);
        let ask = serde_json::json!({"text": "@app hi", "cook": "app"});
        h.on_frame(send(&h, 1, "m1", "c1", ask), &sous, &sam());
        assert!(h.release_passing(&sous).is_empty(), "not let in yet");
        h.room.members[0].admitted = true;
        h.room.members[0].role = RoomRole::Viewer;
        assert!(h.release_passing(&sous).is_empty(), "a Viewer");
        assert_eq!(h.room.held.len(), 1);
        assert!(sous.to_cook.borrow().is_empty());
    }

    #[test]
    fn a_message_held_before_its_sender_became_a_viewer_is_not_sent() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        let out = h.on_frame(
            send(&h, 1, "m1", "c1", serde_json::json!({"text": "hi"})),
            &sous,
            &sam(),
        );
        assert_eq!(acks(&h, &out), [Ack::Held { error: None }]);
        h.room.members[0].role = RoomRole::Viewer;
        let (out, told) = h.approve("m1", "c1", &sous);
        assert_eq!(
            acks(&h, &out),
            [Ack::Refused {
                error: VIEWER_ONLY.into()
            }]
        );
        assert_eq!(
            told.unwrap_err(),
            "Sam's message wasn't sent. They'll be told: Viewers can only look"
        );
        assert!(sous.sent.borrow().is_empty());
    }

    #[test]
    fn a_held_reply_from_a_shared_page_that_didnt_go_never_says_its_writer_will_be_told() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        let id = format!("{PAGE_REPLY_ID}1");
        let hi = serde_json::json!({"text": "hi"});
        h.on_frame(send(&h, 1, "m1", &id, hi), &sous, &sam());
        h.room.members[0].role = RoomRole::Viewer;
        let (_, told) = h.approve("m1", &id, &sous);
        assert_eq!(
            told.unwrap_err(),
            "Sam's message wasn't sent (Viewers can only look). The page they wrote it on can't tell them"
        );
        assert!(sous.sent.borrow().is_empty());

        // A reason that ends its own sentence doesn't leave a period inside the brackets.
        h.room.members[0].role = RoomRole::Collaborator;
        let id = format!("{PAGE_REPLY_ID}2");
        let ghost = serde_json::json!({"text": "@ghost hi", "cook": "ghost"});
        h.on_frame(send(&h, 2, "m1", &id, ghost), &sous, &sam());
        let (_, told) = h.approve("m1", &id, &sous);
        assert_eq!(
            told.unwrap_err(),
            "Sam's message wasn't sent (ghost isn't an agent in P any more). The page they wrote it on can't tell them"
        );
    }

    #[test]
    fn a_message_whose_picture_cant_be_kept_is_said_not_sent_and_gives_back_its_place_in_the_day() {
        let rig = crate::bridge::tests::Rig::new();
        let p = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let threads = crate::chat::Threads::new(rig.bridge.store().dir());
        let sous = AppSous {
            bridge: &rig.bridge,
            threads: &threads,
            project: p.id.clone(),
            tickets: Default::default(),
            read: Default::default(),
            shared: None,
        };
        let guest = Author::guest("m1", "Sam");
        // Base64 of a length no picture has: drawn as an image, but holding no bytes.
        let torn = "Mockups\n\n![Torn](data:image/png;base64,abcde)";
        let e = sous.send(torn, None, &guest, None).unwrap_err();
        let Undelivered::NotSent(why) = &e else {
            panic!("{e:?}")
        };
        assert!(
            why.ends_with("so this message wasn't sent. Try again, or send the picture as a link.")
        );
        let e = sous.send_to("sous", "hi", None, &guest, None).unwrap_err();
        assert!(matches!(e, Undelivered::NotSent(_)), "{e:?}");
        assert!(rig.calls().iter().all(|call| call[0] != "ticket"));

        // A send that says so gives the agent's request for the day back.
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        limit_of(d.path(), 1, 0);
        let gone = serde_json::json!({"text": "@ghost hi", "cook": "ghost"});
        (sous.backends.borrow_mut()).insert("ghost".into(), "claude".into());
        h.room.auto_approve = true;
        let out = h.on_frame(send(&h, 1, "m1", "c1", gone), &sous, &sam());
        assert!(matches!(&acks(&h, &out)[..], [Ack::Refused { .. }]));
        assert!(!crate::request_cap::full(
            d.path(),
            "P",
            "ghost",
            RoomRole::Collaborator,
            "2026-12-20"
        ));
    }

    #[test]
    fn a_held_message_its_channel_stops_is_said_not_sent_and_gives_back_its_place_in_the_day() {
        // What happens to the channel while the message waits, and what its sender and the Owner read.
        type Change = fn(&Path, &str);
        let unread = "The owner's Yoke couldn't read this project's channels, so the message didn't go. Try again.";
        let unread_host = "Sam's message wasn't sent. They'll be told: The owner's Yoke couldn't read this project's channels, so the message didn't go. Try again.";
        fn lock(dir: &Path, mode: u32) {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::Permissions::from_mode(mode);
            std::fs::set_permissions(dir.join("channels"), mode).unwrap();
        }
        let cases: [(Change, &str, &str); 4] = [
            (
                |d, id| {
                    let people = Some(vec!["m2".to_string()]);
                    crate::channels::set_people(d, "P", id, people, "Dan").unwrap();
                },
                "That channel is gone. Choose another one.",
                "Sam's message wasn't sent. They'll be told: That channel is gone. Choose another one.",
            ),
            (
                |d, id| {
                    let agents = Some(vec!["rev".to_string()]);
                    crate::channels::set_agents(d, "P", id, agents, "Dan").unwrap();
                },
                "That agent can't be asked in this channel. Write to one that is in it, or send this in General.",
                "Sam's message wasn't sent. They'll be told: That agent can't be asked in this channel. Write to one that is in it, or send this in General.",
            ),
            (
                |d, _| std::fs::write(d.join("channels/P.json"), "not json").unwrap(),
                unread,
                unread_host,
            ),
            // It can be read, and recording the message in it fails.
            (|d, _| lock(d, 0o500), unread, unread_host),
        ];
        for (change, sender, host) in cases {
            let d = tempfile::tempdir().unwrap();
            let sous = FakeSous::default();
            let mut h = admitted(d.path(), &sous);
            limit_of(d.path(), 1, 0);
            h.room.auto_approve = false;
            let agents = Some(vec!["app".to_string()]);
            let (desk, _) =
                crate::channels::add(d.path(), "P", "Desk", agents, None, "Dan").unwrap();
            let ask = serde_json::json!({"text": "@app hi", "cook": "app", "channel": desk.id});
            let out = h.on_frame(send(&h, 1, "m1", "c1", ask), &sous, &sam());
            assert_eq!(acks(&h, &out), [Ack::Held { error: None }]);
            change(d.path(), &desk.id);
            let (out, told) = h.approve("m1", "c1", &sous);
            lock(d.path(), 0o700);
            let error = sender.into();
            assert_eq!(acks(&h, &out), [Ack::Refused { error }]);
            assert_eq!(told.unwrap_err(), host);
            assert!(sous.to_cook.borrow().is_empty() && h.room.held.is_empty());
            let full = crate::request_cap::full(
                d.path(),
                "P",
                "app",
                RoomRole::Collaborator,
                "2026-12-20",
            );
            assert!(
                !full,
                "nothing went, so the day's one request is left: {sender}"
            );
        }
        // One that needs no Approve is told the same, and leaves the day alone too.
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        limit_of(d.path(), 1, 0);
        h.room.auto_approve = true;
        let (all, _) = crate::channels::add(d.path(), "P", "All", None, None, "Dan").unwrap();
        lock(d.path(), 0o500);
        let ask = serde_json::json!({"text": "@app hi", "cook": "app", "channel": all.id});
        let out = h.on_frame(send(&h, 1, "m1", "c1", ask), &sous, &sam());
        lock(d.path(), 0o700);
        let error = unread.into();
        assert_eq!(acks(&h, &out), [Ack::Refused { error }]);
        assert!(!crate::request_cap::full(
            d.path(),
            "P",
            "app",
            RoomRole::Collaborator,
            "2026-12-20"
        ));
    }

    #[test]
    fn a_collaborators_canvas_change_reaches_the_window_with_their_role() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = with_board(d.path(), &sous);
        h.on_frame(
            from_guest(&h, 1, &crate::canvas_room::tests::part("b-1", "AAEC")),
            &sous,
            &sam(),
        );
        let took = h.take_canvas().parts;
        assert_eq!((took.len(), took[0].role), (1, RoomRole::Collaborator));
        let json = serde_json::to_value(&took[0]).unwrap();
        assert_eq!(json["role"], "collaborator");
    }

    #[test]
    fn reflected_host_canvas_is_not_a_guest_update() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = with_board(d.path(), &sous);
        let part = crate::canvas_room::tests::part("b-1", "AAEC");
        let mut reflected = h.canvas_frame(&part).unwrap();
        reflected.from = Some("m1".into());
        reflected.seq = Some(1);
        h.on_frame(reflected, &sous, &sam());
        assert!(h.take_canvas().parts.is_empty());
    }

    #[test]
    fn a_saved_room_that_wont_parse_never_echoes_its_values() {
        let d = tempfile::tempdir().unwrap();
        let secret = "s3cr3t-room-key-BBBB";
        std::fs::create_dir_all(path(d.path(), "P").parent().unwrap()).unwrap();
        std::fs::write(
            path(d.path(), "P"),
            format!(r#"{{"project":"P","key":"{secret}","last_seq":"{secret}"}}"#),
        )
        .unwrap();
        let e = HostRoom::load(d.path(), "P").err().expect("unreadable");
        assert!(!format!("{e} {e:?}").contains(secret), "leaked in: {e:?}");
    }

    #[test]
    fn the_agents_snapshot_carries_what_the_host_calls_its_concierge() {
        let st = || crate::bridge::KitchenStatus {
            awaiting_release: None,
            kitchen_id: "k".into(),
            agents: vec![],
        };
        let sent = |chief| shared_agents(st(), chief, &BTreeMap::new(), &drodio());
        assert_eq!(sent(" AD ")["chief"], "AD");
        assert_eq!(sent("")["chief"], "");
    }

    fn drodio() -> SharedHost {
        SharedHost {
            name: "DROdio".into(),
            photo: Some("https://img.clerk.com/dan".into()),
            user: Some("user_1".into()),
        }
    }

    #[test]
    fn guests_know_the_host_by_their_profile_or_else_by_their_macs_account() {
        let host = drodio();
        let signed_in = |name: &str| crate::auth::Person {
            user_id: "user_1".into(),
            name: name.into(),
            email: "dan@example.com".into(),
            email_verified: false,
            photo: host.photo.clone(),
            org: None,
            org_name: None,
            username: None,
        };
        assert_eq!(shared_host(Some(signed_in("DROdio")), "Dan Rodio"), host);
        // Someone who never set a name goes by the Mac's, never by their email.
        let by_mac = |photo, user: Option<&str>| SharedHost {
            name: "Dan Rodio".into(),
            photo,
            user: user.map(Into::into),
        };
        let unnamed = shared_host(Some(signed_in(" ")), "Dan Rodio");
        assert_eq!(unnamed, by_mac(host.photo.clone(), Some("user_1")));
        assert_eq!(shared_host(None, "Dan Rodio"), by_mac(None, None));
        // Nor by an address they typed where Clerk asks for a name.
        for typed in [
            "dan@example.com",
            "Dan dan@example.com",
            "Dan <dan@example.com>",
            // Any word with text on both sides of an @ counts, a dotless one too.
            "dan@home",
        ] {
            let sent = shared_host(Some(signed_in(typed)), "Dan Rodio");
            assert_eq!(sent, by_mac(host.photo.clone(), Some("user_1")), "{typed}");
        }
        assert_eq!(
            shared_host(Some(signed_in("@dan")), "Dan Rodio").name,
            "@dan"
        );

        let st = crate::bridge::KitchenStatus {
            awaiting_release: None,
            kitchen_id: "k".into(),
            agents: vec![],
        };
        let sent = shared_agents(st, "", &BTreeMap::new(), &host);
        let shown = serde_json::json!({"name": "DROdio", "photo": host.photo});
        assert_eq!(sent["host"], shown);
    }

    #[test]
    fn guests_see_whose_agent_each_one_is() {
        let st = crate::bridge::KitchenStatus {
            awaiting_release: None,
            kitchen_id: "k".into(),
            agents: vec![crate::bridge::AgentState {
                name: "eng".into(),
                owner: Some(crate::owners::OwnerView {
                    name: "DROdio".into(),
                    user_id: Some("user_drodio".into()),
                    this_mac: false,
                }),
                ..Default::default()
            }],
        };
        let v = shared_agents(st, "", &BTreeMap::new(), &drodio());
        assert_eq!(v["agents"][0]["owner"]["name"], "DROdio");
        assert_eq!(v["agents"][0]["owner"]["this_mac"], false);
        assert!(v["agents"][0]["owner"].get("user_id").is_none());
    }

    #[test]
    fn guests_never_see_an_email_as_whose_agent_it_is() {
        // owners.rs records a host with no name by their email; one recorded under another
        // account on this Mac isn't the host's to rename.
        let owned = |name: &str, user: &str| crate::bridge::AgentState {
            name: format!("{user}-agent"),
            owner: Some(crate::owners::OwnerView {
                name: name.into(),
                user_id: Some(user.into()),
                this_mac: false,
            }),
            ..Default::default()
        };
        let st = crate::bridge::KitchenStatus {
            awaiting_release: None,
            kitchen_id: "k".into(),
            agents: vec![
                owned("dan@example.com", "user_1"),
                owned("eve@example.com", "user_2"),
                owned("Ada", "user_3"),
            ],
        };
        let v = shared_agents(st, "", &BTreeMap::new(), &drodio());
        let names: Vec<&str> = v["agents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a["owner"]["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, ["DROdio", "Someone with no name", "Ada"]);
        assert!(!v.to_string().contains('@'), "{v}");
    }

    fn words(tickets: &[(&str, &str)]) -> TicketWords {
        let mut w = TicketWords::default();
        let active: Vec<&str> = tickets.iter().map(|(t, _)| *t).collect();
        w.refresh(&active, || {
            Ok::<_, ()>(
                tickets
                    .iter()
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .collect(),
            )
        });
        w
    }

    #[test]
    fn guests_see_the_task_a_ticket_names_by_its_bead_id_and_nothing_else_of_the_ticket() {
        let agent = |name: &str, active: Option<&str>| crate::bridge::AgentState {
            name: name.into(),
            state: "busy".into(),
            active: active.map(str::to_string),
            ..Default::default()
        };
        let st = crate::bridge::KitchenStatus {
            awaiting_release: None,
            kitchen_id: "k".into(),
            agents: vec![
                agent("app", Some("T1")),
                agent("mock", Some("T2")),
                agent("ops", Some("T3")),
                agent("idle", None),
            ],
        };
        let words = words(&[
            ("T1", "yoke-7k2.4: Detect when speech starts and stops"),
            (
                "T2",
                "Write the mock data for the board, secret plan inside",
            ),
            ("T3", "yoke-gone: a bead the board doesn't have"),
        ]);
        let beads: BTreeSet<String> = ["yoke-7k2.4", "yoke-7k2.7"]
            .into_iter()
            .map(str::to_string)
            .collect();
        let tasks = task_beads(&st.agents, &words, &beads);
        assert_eq!(
            tasks.iter().collect::<Vec<_>>(),
            vec![(&"app".to_string(), &"yoke-7k2.4".to_string())],
            "only a bead id the board knows"
        );
        let v = shared_agents(st, "", &tasks, &drodio());
        assert_eq!(v["agents"][0]["task"], "yoke-7k2.4");
        for i in 1..4 {
            assert!(v["agents"][i].get("task").is_none());
        }
        let sent = v.to_string();
        assert!(
            !sent.contains("Detect when") && !sent.contains("secret"),
            "no ticket text: {sent}"
        );
    }

    #[test]
    fn a_ticket_names_a_bead_only_by_a_whole_leading_id() {
        assert_eq!(first_word("  yoke-131: Build it"), "yoke-131");
        assert_eq!(first_word("yoke-131. Build it"), "yoke-131");
        assert_eq!(first_word("yoke-131.2 — child"), "yoke-131.2");
        assert_eq!(first_word("yoke-131.md has the plan"), "yoke-131.md");
        assert_eq!(first_word("Fix yoke-131"), "Fix");
        assert_eq!(first_word(""), "");
    }

    #[test]
    fn the_brief_is_read_once_per_new_ticket_and_a_failed_read_keeps_what_is_known() {
        let reads = std::cell::Cell::new(0);
        let brief = |answer: Result<Vec<(&str, &str)>, ()>| {
            reads.set(reads.get() + 1);
            answer.map(|l| {
                l.into_iter()
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .collect()
            })
        };
        let mut w = TicketWords::default();
        w.refresh(&["T1"], || brief(Ok(vec![("T1", "yoke-1: a")])));
        w.refresh(&["T1"], || brief(Ok(vec![])));
        assert_eq!(reads.get(), 1, "a ticket already read isn't read again");
        w.refresh(&["T1", "T2"], || brief(Err(())));
        assert_eq!(reads.get(), 2);
        assert_eq!(
            w.0.get("T1").map(String::as_str),
            Some("yoke-1"),
            "kept through a failed read"
        );
        assert!(!w.0.contains_key("T2"), "asked again next time");
        // The brief doesn't list T2 yet and leaves T1 out: T1 keeps its word, T2 is asked again.
        w.refresh(&["T1", "T2"], || brief(Ok(vec![("T1", "changed")])));
        assert_eq!(w.0.get("T1").map(String::as_str), Some("yoke-1"));
        assert!(!w.0.contains_key("T2"));
        w.refresh(&["T2"], || {
            brief(Ok(vec![("T2", "yoke-2 next"), ("T1", "changed")]))
        });
        assert_eq!(reads.get(), 4);
        assert_eq!(w.0.get("T2").map(String::as_str), Some("yoke-2"));
        assert!(!w.0.contains_key("T1"), "a finished ticket is forgotten");
        w.refresh(&[], || brief(Ok(vec![])));
        assert_eq!(reads.get(), 4, "nothing active, nothing to read");
    }

    #[test]
    fn a_kitchen_owner_field_is_never_taken_as_the_owner() {
        let a: crate::bridge::AgentState =
            serde_json::from_value(serde_json::json!({"name": "eng", "owner": "someone else"}))
                .unwrap();
        assert_eq!(a.owner, None);
    }

    #[test]
    fn a_help_tickets_link_stays_on_the_mac_that_filed_it() {
        let link = "https://yoke.is/support/t/#0123456789abcdef0123456789abcdef0123456789abcdef";
        let line = |alias: &str, role: &str| Event::Bot {
            id: "m1".into(),
            at: 1,
            alias: alias.into(),
            role: role.into(),
            from: "Help".into(),
            text: format!("Filed. Your ticket is at {link}. The Yoke team replies by email."),
            author: Default::default(),
        };
        let Some(Event::Bot { text, .. }) = fit_event(line("help", "bot")) else {
            panic!("the line still goes")
        };
        assert_eq!(
            text,
            "Filed. Your ticket is at a private link. The Yoke team replies by email."
        );
        // What a person writes goes as they wrote it.
        assert_eq!(
            fit_event(line("help", "me")),
            Some(line("help", "me")),
            "a person's own words"
        );
    }

    #[test]
    fn a_messages_ticket_id_stays_off_the_room() {
        let e = Event::Sent {
            id: "01M".into(),
            at: 5,
            text: "hi".into(),
            to: "P".into(),
            label: "AD".into(),
            cook: None,
            context: None,
            author: Author::default(),
            ticket: Some("t1".into()),
            group_id: None,
            unwatched: false,
        };
        let Some(Event::Sent { ticket, text, .. }) = fit_event(e) else {
            panic!("expected the message")
        };
        assert_eq!((ticket, text.as_str()), (None, "hi"));
    }

    #[test]
    fn a_cancel_goes_to_the_room_as_it_is() {
        // A deleted one too, so the message is gone from every guest's window.
        for deleted in [false, true] {
            let e = Event::Cancelled {
                id: "01M".into(),
                at: 5,
                deleted,
            };
            assert_eq!(fit_event(e.clone()), Some(e));
        }
    }

    #[test]
    fn a_busy_agent_that_is_still_busy_sends_no_new_agents_frame() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        let busy = |secs: u64| {
            let a: crate::bridge::AgentState = serde_json::from_value(serde_json::json!({
                "name": "eng", "role": "cook", "state": "busy", "active": "T1", "active_seconds": secs
            }))
            .unwrap();
            crate::bridge::KitchenStatus {
                awaiting_release: None,
                kitchen_id: "k".into(),
                agents: vec![a],
            }
        };
        assert!(h
            .snapshot(
                "agents",
                &shared_agents(busy(10), "", &BTreeMap::new(), &drodio())
            )
            .is_some());
        assert!(
            h.snapshot(
                "agents",
                &shared_agents(busy(70), "", &BTreeMap::new(), &drodio())
            )
            .is_none(),
            "only the clock moved"
        );
    }

    #[test]
    fn closing_withdraws_invites_and_members_and_survives_a_partial_failure() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        h.keyless_invite("inv1", "s");
        let two = vec![
            Member {
                id: "m1".into(),
                name: "Sam".into(),
                admitted: true,
                ..Default::default()
            },
            Member {
                id: "m2".into(),
                name: "Alex".into(),
                admitted: true,
                ..Default::default()
            },
        ];
        let relay = Stuck {
            members: two,
            stuck: RefCell::new(vec!["m2".into()]),
            gone: RefCell::default(),
        };
        assert!(h
            .shut(&relay, false)
            .unwrap_err()
            .contains("sharing is still on"));
        assert!(path(d.path(), "P").exists() && !h.is_closed());
        assert_eq!(
            h.room
                .members
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            vec!["m2"]
        );
        assert!(h.room.invites.is_empty());
        // The relay recovers: closing again finishes the job.
        relay.stuck.borrow_mut().clear();
        h.shut(&relay, false).unwrap();
        assert!(h.is_closed() && !path(d.path(), "P").exists());
        assert_eq!(*relay.gone.borrow(), vec!["inv1", "m1", "m2"]);
        h.shut(&relay, false).unwrap();
    }

    #[test]
    fn closing_with_try_all_tries_everyone_but_keeps_the_record_until_the_relay_confirms() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        h.keyless_invite("inv1", "s");
        let two = vec![
            Member {
                id: "m1".into(),
                name: "Sam".into(),
                admitted: true,
                ..Default::default()
            },
            Member {
                id: "m2".into(),
                name: "Alex".into(),
                admitted: true,
                ..Default::default()
            },
        ];
        let relay = Stuck {
            members: two,
            stuck: RefCell::new(vec!["inv1".into(), "m1".into()]),
            gone: RefCell::default(),
        };
        assert!(h.shut(&relay, true).is_err());
        assert_eq!(*relay.gone.borrow(), vec!["m2"]);
        assert!(!h.is_closed() && path(d.path(), "P").exists());
        // A later try (the next launch) finishes from the saved record.
        relay.stuck.borrow_mut().clear();
        let mut later = HostRoom::load(d.path(), "P").unwrap().unwrap();
        later.shut(&relay, true).unwrap();
        assert!(!path(d.path(), "P").exists());
    }

    #[test]
    fn a_room_the_relay_has_lost_closes() {
        struct Lost;
        impl Members for Lost {
            fn list(&self) -> Result<Vec<Member>, String> {
                Err(ROOM_GONE.into())
            }
            fn admit(&self, _: &str) -> Result<(), String> {
                Err(ROOM_GONE.into())
            }
            fn revoke(&self, _: &str) -> Result<bool, String> {
                Ok(true)
            }
            fn drop_invite(&self, _: &str) -> Result<bool, String> {
                Ok(false)
            }
            fn invite(&self, _: RoomRole) -> Result<(String, String), String> {
                Err(ROOM_GONE.into())
            }
        }
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        h.room.members.push(Member {
            id: "m1".into(),
            name: "Sam".into(),
            admitted: true,
            ..Default::default()
        });
        h.shut(&Lost, false).unwrap();
        assert!(h.is_closed() && h.room.members.is_empty());

        // A request still waiting when it closes is entered as withdrawn, as a Remove enters it.
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        let body = serde_json::json!({"text": "hi", "cook": "rev"});
        let out = h.on_frame(send(&h, 1, "m1", "c1", body), &sous, &sam());
        assert_eq!(acks(&h, &out), [Ack::Held { error: None }]);
        h.shut(&Lost, false).unwrap();
        let by = Approval::WithdrawnBy {
            name: "the owner".into(),
        };
        let link = || "message:c1".to_string();
        assert_eq!(
            gate_entries(d.path()),
            [
                ("request".to_string(), Approval::Pending, link()),
                ("withdrawal".to_string(), by, link())
            ]
        );
        assert!(h.is_closed() && h.room.held.is_empty());

        // A canvas still with the window never goes, so it gives back its place in the day.
        let d = tempfile::tempdir().unwrap();
        let mut h = canvas_at_the_limit(d.path(), &FakeSous::default(), false);
        h.shut(&Lost, false).unwrap();
        assert_eq!(places_left(d.path()), 1);
        // The same when the relay deleted the room, and for a saved one that isn't running.
        let d = tempfile::tempdir().unwrap();
        canvas_at_the_limit(d.path(), &FakeSous::default(), false);
        let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
        h.close().unwrap();
        assert_eq!(places_left(d.path()), 1);
    }

    /// A key-less invite made in `h`, as the host's app makes one: its token.
    pub(crate) fn link_token(h: &mut HostRoom) -> String {
        let link = h.keyless_invite("inv-2", "inv-secret-2");
        crate::guest::parse_link(&link, "").unwrap().token.unwrap()
    }

    pub(crate) fn link_token_count(h: &HostRoom) -> usize {
        h.room.key_tokens.len()
    }

    /// The emailed invites kept in the room's file under `dir` as letting their address in.
    pub(crate) fn addressed_on_disk(dir: &Path, project: &str) -> Vec<String> {
        let h = HostRoom::load(dir, project).unwrap().unwrap();
        h.room.emailed_invites.into_keys().collect()
    }

    /// Use up the token of invite `id`, as its holder's ask for the room key does. Whether it had one.
    pub(crate) fn use_link_token(h: &mut HostRoom, id: &str) -> bool {
        h.room.key_tokens.remove(id).is_some()
    }

    /// The key token `h` keeps for the invite `id`, if any.
    pub(crate) fn key_token(h: &HostRoom, id: &str) -> Option<String> {
        h.room.key_tokens.get(id).cloned()
    }

    pub(crate) fn sam() -> FakeMembers {
        // The relay's own `admitted` doesn't count: only the host's Admit does.
        FakeMembers(vec![Member {
            id: "m1".into(),
            name: "Sam".into(),
            admitted: true,
            ..Default::default()
        }])
    }

    pub(crate) fn host_room(dir: &Path) -> HostRoom {
        let mut h =
            HostRoom::new(dir, new_room("P", "https://relay.test", "r1", "org_1", 0)).unwrap();
        h.library_unicast = true;
        // Most tests here follow a message on to its agent; the approval gate's own tests turn
        // this back off, as a new room has it.
        h.room.auto_approve = true;
        h
    }

    /// `project`'s room saved under `dir`, with Sam (m1) let in.
    pub(crate) fn sam_in(dir: &Path, project: &str) {
        let room = new_room(project, "https://relay.test", "r1", "org_1", 0);
        let mut h = HostRoom::new(dir, room).unwrap();
        h.admit("m1", &FakeSous::default(), &sam()).1.unwrap();
        h.persist();
    }

    /// A guest's Library ask as the relay passes it to the host.
    pub(crate) fn library_ask(h: &HostRoom, from: &str, ask: &crate::library_room::Ask) -> Frame {
        let room = &h.room.room;
        let parts = crate::library_room::seal(&h.key, Sender::Guest, room, "q1", ask, &[]);
        Frame {
            from: Some(from.into()),
            ..parts.unwrap().remove(0)
        }
    }

    pub(crate) fn send(
        h: &HostRoom,
        seq: u64,
        from: &str,
        id: &str,
        body: serde_json::Value,
    ) -> Frame {
        Frame {
            v: 1,
            seq: Some(seq),
            from: Some(from.into()),
            kind: "send".into(),
            body: Some(guest_body(&h.key, &h.room.room, id, &body)),
            ..Frame::default()
        }
    }

    pub(crate) fn acks(h: &HostRoom, frames: &[Frame]) -> Vec<Ack> {
        frames
            .iter()
            .filter(|f| f.kind == "ack")
            .map(|f| {
                let (_, plain) = h
                    .key
                    .open(Sender::Host, "ack", "r1", f.body.as_deref().unwrap())
                    .unwrap();
                serde_json::from_value(
                    serde_json::from_slice::<serde_json::Value>(&plain).unwrap()["ack"].clone(),
                )
                .unwrap()
            })
            .collect()
    }

    fn admitted(dir: &Path, sous: &FakeSous) -> HostRoom {
        let mut h = host_room(dir);
        h.admit("m1", sous, &sam()).1.unwrap();
        h
    }

    /// The host's app was told that `member` left and can't check it.
    pub(crate) fn leave_unchecked(h: &mut HostRoom, member: &str) {
        h.unchecked_leaves.push(member.into());
    }

    /// A room whose key changed once: epoch 1 seals, and the host signed its announcement.
    fn changed_once(dir: &Path, sous: &FakeSous) -> (HostRoom, RoomKey) {
        struct Kc(std::cell::RefCell<Option<Vec<u8>>>);
        impl crate::device::Vault for &Kc {
            fn get(&self) -> Result<Option<Vec<u8>>, String> {
                Ok(self.0.borrow().clone())
            }
            fn set(&self, b: &[u8]) -> Result<(), String> {
                *self.0.borrow_mut() = Some(b.to_vec());
                Ok(())
            }
        }
        let mut h = admitted(dir, sous);
        let first = RoomKey::decode(&h.room.key).unwrap();
        let next = RoomKey::random().at(1);
        let kc = Kc(Default::default());
        let chains = crate::device::HostChains::new("r1");
        let announced = chains
            .announce(
                &crate::device::DeviceKey::random(),
                &crate::device::numbers::RoomNumbers::new(&kc),
                &next,
                h.room.last_seq,
            )
            .unwrap();
        h.room.keys.push(EpochKey {
            epoch: 1,
            key: next.encode(),
        });
        h.room.announcement = Some(announced);
        h.save().unwrap();
        let mut h = HostRoom::load(dir, "P").unwrap().unwrap();
        h.library_unicast = true;
        assert_eq!(h.key.epoch(), 1);
        (h, first)
    }

    /// A reply posted on the page of the live link `share`, as the relay passes it on from `from`.
    fn share_reply(seq: u64, from: &str, share: &str, id: &str, key: &[u8], text: &str) -> Frame {
        let sealed = crate::item_shares::seal_reply(key, &serde_json::json!({ "text": text }));
        Frame {
            v: 1,
            seq: Some(seq),
            from: Some(from.into()),
            kind: SHARE_REPLY.into(),
            body: Some(
                serde_json::json!({ "share": share, "id": id, "sealed": sealed }).to_string(),
            ),
            ..Frame::default()
        }
    }

    fn shared_task(dir: &Path, share: &str) -> Vec<u8> {
        crate::item_shares::live_link(
            dir,
            "r1",
            share,
            crate::item_shares::Target {
                kind: crate::item_shares::Kind::Task,
                id: "demo-1".into(),
            },
        )
    }

    #[test]
    fn the_host_tells_the_relay_it_posts_replies_from_shared_item_pages() {
        let dir = tempfile::tempdir().unwrap();
        let auth: serde_json::Value =
            serde_json::from_str(&host_room(dir.path()).auth("tok")).unwrap();
        assert_eq!(auth["shareReplies"], true);
        assert_eq!(auth["type"], "auth");
    }

    #[test]
    fn a_members_reply_from_a_shared_item_page_goes_into_the_chat_once_as_theirs() {
        let dir = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(dir.path(), &sous);
        let share = "a".repeat(32);
        let key = shared_task(dir.path(), &share);
        let out = h.on_frame(
            share_reply(5, "m1", &share, "reply-0000000001", &key, "Looks good"),
            &sous,
            &sam(),
        );
        assert!(out.is_empty(), "{out:?}");
        let sent = sous.sent.borrow().clone();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].0, "Looks good");
        assert_eq!(sent[0].1, Author::guest("m1", "Sam"));
        assert_eq!(
            sous.contexts.borrow()[0].as_deref(),
            Some("Reply on the shared task demo-1")
        );
        assert_eq!(h.room.last_seq, 5);
        // The same reply again, as a retried post or after a restart: taken once.
        h.on_frame(
            share_reply(6, "m1", &share, "reply-0000000001", &key, "Looks good"),
            &sous,
            &sam(),
        );
        let mut h = HostRoom::load(dir.path(), "P").unwrap().unwrap();
        h.on_frame(
            share_reply(7, "m1", &share, "reply-0000000001", &key, "Looks good"),
            &sous,
            &sam(),
        );
        assert_eq!(sous.sent.borrow().len(), 1);
    }

    #[test]
    fn a_reply_from_a_shared_item_page_needs_a_live_link_here_and_someone_who_may_post() {
        let dir = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(dir.path(), &sous);
        let share = "a".repeat(32);
        let key = shared_task(dir.path(), &share);
        let stranger = crate::item_shares::live_link(
            dir.path(),
            "f".repeat(32).as_str(),
            &"b".repeat(32),
            crate::item_shares::Target {
                kind: crate::item_shares::Kind::Task,
                id: "demo-1".into(),
            },
        );
        // Sealed with another room's link, or naming a link this Mac doesn't have.
        h.on_frame(
            share_reply(1, "m1", &share, "reply-0000000001", &stranger, "x"),
            &sous,
            &sam(),
        );
        h.on_frame(
            share_reply(2, "m1", &"c".repeat(32), "reply-0000000002", &key, "x"),
            &sous,
            &sam(),
        );
        // Someone the host hasn't admitted waits for Admit; a Viewer is refused.
        h.on_frame(
            share_reply(3, "m2", &share, "reply-0000000003", &key, "let me in"),
            &sous,
            &sam(),
        );
        assert!(h
            .room
            .held
            .iter()
            .any(|x| x.member == "m2" && x.text == "let me in"));
        let viewer = FakeMembers(vec![Member {
            id: "m1".into(),
            name: "Sam".into(),
            admitted: true,
            role: RoomRole::Viewer,
            ..Default::default()
        }]);
        h.refresh(&viewer).unwrap();
        h.on_frame(
            share_reply(4, "m1", &share, "reply-0000000004", &key, "x"),
            &sous,
            &viewer,
        );
        assert!(sous.sent.borrow().is_empty());
        // Waiting for the host's Approve, as every room does, a member's reply is held like their
        // other messages.
        h.refresh(&sam()).unwrap();
        h.room.auto_approve = false;
        h.on_frame(
            share_reply(5, "m1", &share, "reply-0000000005", &key, "held"),
            &sous,
            &sam(),
        );
        assert!(sous.sent.borrow().is_empty());
        assert!(h
            .room
            .held
            .iter()
            .any(|x| x.member == "m1" && x.text == "held"));
    }

    #[test]
    fn the_hosts_own_reply_from_a_shared_item_page_goes_into_the_chat_as_the_hosts() {
        let dir = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(dir.path());
        // As a new room asks: the host's own words aren't held for anyone's Approve.
        h.room.auto_approve = false;
        let hello = Frame {
            v: 1,
            seq: Some(0),
            kind: "hello".into(),
            member: Some("user_host".into()),
            ..Frame::default()
        };
        h.on_frame(hello, &sous, &sam());
        let share = "a".repeat(32);
        let key = shared_task(dir.path(), &share);
        h.on_frame(
            share_reply(1, "user_host", &share, "reply-0000000001", &key, "Mine"),
            &sous,
            &sam(),
        );
        h.on_frame(
            share_reply(2, "user_host", &share, "reply-0000000001", &key, "Mine"),
            &sous,
            &sam(),
        );
        let sent = sous.sent.borrow().clone();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].1.role, Role::Host);
        assert_eq!(sent[0].1.name, "Dan");
        assert_eq!(
            sous.contexts.borrow()[0].as_deref(),
            Some("Reply on the shared task demo-1")
        );
    }

    #[test]
    fn the_hosts_own_reply_that_the_chat_refused_is_kept_and_posted_on_a_later_try() {
        let dir = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(dir.path());
        h.room.auto_approve = false;
        let hello = Frame {
            v: 1,
            seq: Some(0),
            kind: "hello".into(),
            member: Some("user_host".into()),
            ..Frame::default()
        };
        h.on_frame(hello, &sous, &sam());
        let share = "a".repeat(32);
        let key = shared_task(dir.path(), &share);
        *sous.fail.borrow_mut() = Some("the thread is busy".into());
        let reply = |seq| share_reply(seq, "user_host", &share, "reply-0000000001", &key, "Mine");
        h.on_frame(reply(1), &sous, &sam());
        h.on_frame(reply(2), &sous, &sam());
        assert!(sous.sent.borrow().is_empty());
        assert_eq!(h.room.host_replies.len(), 1, "kept once, a repeat included");
        assert!(!h.retry_host_replies(&sous), "the chat still refuses it");
        let saved = HostRoom::load(dir.path(), "P").unwrap().unwrap();
        assert_eq!(saved.room.host_replies.len(), 1, "kept through a restart");

        *sous.fail.borrow_mut() = None;
        assert!(h.retry_host_replies(&sous));
        let sent = sous.sent.borrow().clone();
        assert_eq!(sent.len(), 1);
        assert_eq!((sent[0].0.as_str(), sent[0].1.role), ("Mine", Role::Host));
        assert_eq!(
            sous.contexts.borrow()[0].as_deref(),
            Some("Reply on the shared task demo-1")
        );
        assert!(h.room.host_replies.is_empty());
        assert!(!h.retry_host_replies(&sous));
        h.on_frame(reply(3), &sous, &sam());
        assert_eq!(sous.sent.borrow().len(), 1, "posted once");

        // At most HOST_REPLIES_KEPT wait, the newest, in order.
        *sous.fail.borrow_mut() = Some("the thread is busy".into());
        for n in 0..=HOST_REPLIES_KEPT as u64 {
            let id = format!("reply-{n:010}x");
            let text = format!("r{n}");
            h.on_frame(
                share_reply(10 + n, "user_host", &share, &id, &key, &text),
                &sous,
                &sam(),
            );
        }
        let kept: Vec<&str> = h
            .room
            .host_replies
            .iter()
            .map(|r| r.text.as_str())
            .collect();
        assert_eq!(kept.len(), HOST_REPLIES_KEPT);
        assert_eq!((kept[0], kept[HOST_REPLIES_KEPT - 1]), ("r1", "r20"));
    }

    #[test]
    fn the_host_drops_a_members_frames_under_an_older_key_and_tells_them_once() {
        let dir = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let (mut h, first) = changed_once(dir.path(), &sous);
        let old = |seq: u64, id: &str| Frame {
            v: 1,
            seq: Some(seq),
            from: Some("m1".into()),
            kind: "send".into(),
            body: Some(guest_body(
                &first,
                "r1",
                id,
                &serde_json::json!({"text": "hi"}),
            )),
            ..Frame::default()
        };
        let told = |out: &[Frame]| out.iter().filter(|f| f.kind == EPOCH).count();
        let out = h.on_frame(old(10, "o1"), &sous, &sam());
        assert_eq!(told(&out), 1, "{out:?}");
        assert_eq!(out[0].to.as_deref(), Some("m1"));
        let a: crate::device::epochs::Announcement =
            serde_json::from_str(out[0].body.as_deref().unwrap()).unwrap();
        assert_eq!(a.body.epoch, 1);
        assert!(sous.sent.borrow().is_empty() && acks(&h, &out).is_empty());
        assert_eq!(h.room.last_seq, 10);
        // Sent again: dropped, not answered again.
        let out = h.on_frame(old(11, "o2"), &sous, &sam());
        assert_eq!(told(&out), 0);
        assert!(out.is_empty());
        // A replay after a restart is dropped too, and still answered only once.
        let mut h = HostRoom::load(dir.path(), "P").unwrap().unwrap();
        let out = h.on_frame(old(12, "o3"), &sous, &sam());
        assert!(out.is_empty() && sous.sent.borrow().is_empty());
        // Live presence under the old key goes nowhere.
        let cursor = Frame {
            from: Some("m1".into()),
            ..crate::canvas_room::seal_cursor(&first, Sender::Guest, "r1", &serde_json::json!({}))
        };
        assert!(h.on_frame(cursor, &sous, &sam()).is_empty());
        // Under the current key it goes through.
        h.on_frame(
            send(&h, 13, "m1", "n1", serde_json::json!({"text": "hi"})),
            &sous,
            &sam(),
        );
        assert_eq!(sous.sent.borrow().len(), 1);
    }

    #[test]
    fn a_cached_owner_must_be_admitted_on_the_current_relay_roster() {
        let dir = tempfile::tempdir().unwrap();
        let mut h = admitted(dir.path(), &FakeSous::default());
        h.room.members[0].role = RoomRole::Owner;
        let is_owner = |role| role == RoomRole::Owner;
        let current = FakeMembers(vec![Member {
            id: "m2".into(),
            name: "Rae".into(),
            admitted: true,
            role: RoomRole::Owner,
            ..Default::default()
        }]);
        assert_eq!(
            h.confirm_role("m1", &current, is_owner, "Only Owners"),
            Err("Only Owners".into())
        );
    }

    #[test]
    fn a_guest_never_sees_the_hosts_library_path_or_parser_message() {
        use crate::library_room::Ask;
        let dir = tempfile::tempdir().unwrap();
        let mut h = admitted(dir.path(), &FakeSous::default());
        let index = dir
            .path()
            .join("library")
            .join(&h.room.project)
            .join("items.json");
        std::fs::create_dir_all(index.parent().unwrap()).unwrap();
        std::fs::write(&index, b"{ not json").unwrap();
        let error = h
            .library_answer("m1", Ask::List {}, Vec::new(), &FakeSous::default(), &sam())
            .unwrap_err();
        assert!(!error.contains("items.json"), "{error}");
        assert!(
            !error.contains(&dir.path().display().to_string()),
            "{error}"
        );
        assert!(!error.contains("line 1"), "{error}");
        assert_eq!(error, LIBRARY_UNREADABLE);
    }

    /// The host's Memory as an Owner's ask reaches it through the relay, and what comes back.
    fn memory_answer(
        h: &mut HostRoom,
        members: &FakeMembers,
    ) -> Option<crate::library_room::Reply> {
        let ask = library_ask(h, "m1", &crate::library_room::Ask::Memory {});
        answer_to(h, ask, members)
    }

    /// The host's whole answer to `ask`, which it sends to m1 alone.
    fn answer_to(
        h: &mut HostRoom,
        ask: Frame,
        members: &FakeMembers,
    ) -> Option<crate::library_room::Reply> {
        answer_by(h, ask, &FakeSous::default(), members)
    }

    fn answer_by(
        h: &mut HostRoom,
        ask: Frame,
        sous: &FakeSous,
        members: &FakeMembers,
    ) -> Option<crate::library_room::Reply> {
        use crate::library_room::{open, Assembler, REPLY_KIND};
        let frames = h.on_frame(ask, sous, members);
        if frames.is_empty() {
            return None;
        }
        let mut whole = Assembler::default();
        let mut got = None;
        for f in frames {
            // Only the asker is sent the answer.
            assert_eq!((f.kind.as_str(), f.to.as_deref()), (REPLY_KIND, Some("m1")));
            let part = open(&h.key, Sender::Host, "r1", f.body.as_deref().unwrap()).unwrap();
            got = whole.take("host", part, std::time::Instant::now());
        }
        let (header, _) = got.unwrap().unwrap();
        Some(serde_json::from_slice(&header).unwrap())
    }

    /// The host's one answer to `from`'s `ask`, which went to them alone; None with no answer.
    fn answered(
        h: &mut HostRoom,
        relay: &FakeMembers,
        from: &str,
        ask: crate::library_room::Ask,
    ) -> Option<crate::library_room::Reply> {
        use crate::library_room::{open, Assembler, REPLY_KIND};
        let ask = library_ask(h, from, &ask);
        let mut frames = h.on_frame(ask, &FakeSous::default(), relay);
        frames.extend(h.pictures_read());
        assert!(frames.len() < 2);
        let f = frames.pop()?;
        assert_eq!((f.kind.as_str(), f.to.as_deref()), (REPLY_KIND, Some(from)));
        let part = open(&h.key, Sender::Host, "r1", f.body.as_deref().unwrap()).unwrap();
        let whole = Assembler::default().take("host", part, std::time::Instant::now());
        Some(serde_json::from_slice(&whole.unwrap().unwrap().0).unwrap())
    }

    /// A room with Sam (m1), an Owner, and Kim (m2), a Viewer, both let in.
    fn sam_and_kim(dir: &Path) -> (HostRoom, FakeMembers) {
        let mut relay = sam();
        relay.0[0].role = RoomRole::Owner;
        relay.0.push(Member {
            id: "m2".into(),
            name: "Kim".into(),
            admitted: true,
            role: RoomRole::Viewer,
            ..Default::default()
        });
        let mut h = host_room(dir);
        for id in ["m1", "m2"] {
            h.admit(id, &FakeSous::default(), &relay).1.unwrap();
        }
        (h, relay)
    }

    /// Who the host's app says has checked in.
    fn checked_in(h: &mut HostRoom) -> Vec<String> {
        h.check_in_ages(crate::chat::now_ms())
            .people
            .into_keys()
            .collect()
    }

    #[test]
    fn an_owner_sees_which_people_checked_in_and_nobody_else_may_ask() {
        use crate::library_room::{Ask, Reply, OWNERS_CHECK_INS};
        let d = tempfile::tempdir().unwrap();
        let (mut h, relay) = sam_and_kim(d.path());
        // Being let in and connected isn't checking in.
        assert_eq!(
            answered(&mut h, &relay, "m1", Ask::CheckIns {}),
            Some(Reply::CheckIns {
                ages: Default::default()
            })
        );
        let said = answered(&mut h, &relay, "m2", Ask::CheckIn {});
        assert_eq!(said, Some(Reply::CheckedIn {}));
        let Some(Reply::CheckIns { ages }) = answered(&mut h, &relay, "m1", Ask::CheckIns {})
        else {
            panic!("no ages");
        };
        assert_eq!(ages.host, None);
        assert_eq!(ages.people.keys().collect::<Vec<_>>(), ["m2"]);
        assert!(ages.people["m2"] < 60);
        h.host_checked_in(crate::chat::now_ms());
        answered(&mut h, &relay, "m1", Ask::CheckIn {});
        let ages = h.check_in_ages(crate::chat::now_ms());
        assert!(ages.host.is_some());
        assert_eq!(ages.people.len(), 2);

        let refused = Some(Reply::Refused {
            error: OWNERS_CHECK_INS.into(),
        });
        for role in [RoomRole::Lead, RoomRole::Collaborator, RoomRole::Viewer] {
            h.room.members[1].role = role;
            let mut listed = FakeMembers(relay.0.clone());
            listed.0[1].role = role;
            let got = answered(&mut h, &listed, "m2", Ask::CheckIns {});
            assert_eq!(got, refused, "{role:?}");
        }
        // The host's record says Owner, but the relay says they are a Viewer now.
        h.room.members[1].role = RoomRole::Owner;
        assert_eq!(answered(&mut h, &relay, "m2", Ask::CheckIns {}), refused);
    }

    #[test]
    fn someone_not_let_in_or_removed_neither_checks_in_nor_sees_who_did() {
        use crate::library_room::Ask;
        let d = tempfile::tempdir().unwrap();
        let (mut h, relay) = sam_and_kim(d.path());
        h.room.members[0].admitted = false;
        for ask in [Ask::CheckIn {}, Ask::CheckIns {}] {
            assert_eq!(answered(&mut h, &relay, "m1", ask), None);
        }
        h.room.members[0].admitted = true;
        h.room.revoked.push("m1".into());
        for ask in [Ask::CheckIn {}, Ask::CheckIns {}] {
            assert_eq!(answered(&mut h, &relay, "m1", ask), None);
        }
        h.room.revoked.clear();
        assert!(checked_in(&mut h).is_empty());
    }

    #[test]
    fn a_check_in_is_forgotten_when_that_person_goes_and_all_are_when_the_connection_is_lost() {
        use crate::library_room::Ask;
        let d = tempfile::tempdir().unwrap();
        type Change = fn(&mut HostRoom, &FakeMembers);
        let one: [(&str, Change); 6] = [
            ("removed", |h, relay| h.revoke("m2", relay).unwrap()),
            ("left", |h, _| {
                h.left("m2", &FakeMembers(vec![sam().0.remove(0)]))
            }),
            ("left, unconfirmed", |h, _| {
                h.left("m2", &FakeMembers(Vec::new()))
            }),
            ("left and already back", |h, relay| h.left("m2", relay)),
            ("left, confirmed by a later list", |h, relay| {
                leave_unchecked(h, "m2");
                h.take_in(vec![relay.0[0].clone()], true, true);
            }),
            ("back, waiting for Admit", |h, _| h.came_back("m2")),
        ];
        for (how, change) in one {
            let (mut h, relay) = sam_and_kim(d.path());
            for id in ["m1", "m2"] {
                answered(&mut h, &relay, id, Ask::CheckIn {});
            }
            assert_eq!(checked_in(&mut h), ["m1", "m2"], "{how}");
            change(&mut h, &relay);
            assert_eq!(checked_in(&mut h), ["m1"], "{how}");
            // Let in again, they haven't checked in again.
            h.unchecked_leaves.clear();
            h.room.revoked.clear();
            if h.member("m2").is_none() {
                h.room.members.push(relay.0[1].clone());
            }
            h.room.members[1].admitted = true;
            assert_eq!(checked_in(&mut h), ["m1"], "{how}");
        }
        let hello = Frame {
            kind: "hello".into(),
            library_unicast: Some(true),
            ..Frame::default()
        };
        let (mut h, relay) = sam_and_kim(d.path());
        answered(&mut h, &relay, "m1", Ask::CheckIn {});
        h.lost_track();
        assert!(checked_in(&mut h).is_empty(), "disconnected");
        answered(&mut h, &relay, "m1", Ask::CheckIn {});
        h.on_frame(hello, &FakeSous::default(), &relay);
        assert!(checked_in(&mut h).is_empty(), "reconnected");
        // Nothing of it is on disk for a restart to read back.
        answered(&mut h, &relay, "m1", Ask::CheckIn {});
        drop(h);
        let mut again = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert_eq!(again.room.members.len(), 2);
        assert!(checked_in(&mut again).is_empty(), "restarted");
    }

    /// What `frames` answer m1's ask for the agents' pictures with, or None with no answer.
    fn pictures_in(
        h: &HostRoom,
        frames: Vec<Frame>,
    ) -> Option<Result<Vec<crate::progress_pictures::Picture>, String>> {
        use crate::library_room::{open, Assembler, Reply, REPLY_KIND};
        let mut whole = Assembler::default();
        let mut got = None;
        for f in frames {
            assert_eq!((f.kind.as_str(), f.to.as_deref()), (REPLY_KIND, Some("m1")));
            let part = open(&h.key, Sender::Host, "r1", f.body.as_deref().unwrap()).unwrap();
            got = whole.take("host", part, std::time::Instant::now());
        }
        let (header, sent) = got?.unwrap();
        Some(match serde_json::from_slice(&header).unwrap() {
            Reply::Pictures {} => Ok(crate::progress_pictures::from_host(&sent).unwrap()),
            Reply::Refused { error } => Err(error),
            other => panic!("{other:?}"),
        })
    }

    /// A host in whose room m1 has `role`, by its own record and the relay's, and whose people
    /// were sent the agents atlas and birch.
    fn host_with_agents(dir: &Path, role: RoomRole) -> (HostRoom, FakeMembers) {
        let mut h = admitted(dir, &FakeSous::default());
        h.room.members[0].role = role;
        let mut relay = sam();
        relay.0[0].role = role;
        let agent = |name: &str| serde_json::json!({"name": name, "role": "eng", "state": "busy"});
        let all = serde_json::json!({"agents": [agent("atlas"), agent("birch")]});
        h.snapshot("agents", &all).unwrap();
        (h, relay)
    }

    fn pictures_ask(h: &HostRoom, have: &[(&str, &str)]) -> Frame {
        let have = have.iter().map(|(a, s)| (a.to_string(), s.to_string()));
        let ask = crate::library_room::Ask::Pictures {
            have: have.collect(),
        };
        library_ask(h, "m1", &ask)
    }

    fn a_picture() -> crate::progress_pictures::Picture {
        crate::progress_pictures::Picture {
            agent: "atlas".into(),
            stamp: "1700-9".into(),
            at: 1_700_000,
            new: Some(crate::progress_pictures::Content {
                words: "The new Board".into(),
                image: "data:image/jpeg;base64,/9j/4AAQ".into(),
            }),
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn an_admitted_owner_gets_the_pictures_the_projects_agents_saved_and_no_others() {
        let rig = crate::bridge::tests::Rig::new();
        let p = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let threads = crate::chat::Threads::new(rig.bridge.store().dir());
        let sous = AppSous {
            bridge: &rig.bridge,
            threads: &threads,
            project: p.id.clone(),
            tickets: Default::default(),
            read: Default::default(),
            shared: None,
        };
        let save = |swarm: &str, agent: &str| {
            let dir = rig.dir.path().join(".yoke/progress").join(swarm);
            std::fs::create_dir_all(&dir).unwrap();
            let file = dir.join(format!("{agent}.picture"));
            std::fs::write(file, format!("{agent} in {swarm}\n/9j/4AAQ")).unwrap();
        };
        // cedar has left the project, and dove works in another.
        for (swarm, agent) in [
            ("chef", "atlas"),
            ("chef", "birch"),
            ("chef", "cedar"),
            ("baker", "dove"),
        ] {
            save(swarm, agent);
        }
        let d = tempfile::tempdir().unwrap();
        let (mut h, relay) = host_with_agents(d.path(), RoomRole::Owner);
        let mut read = |have: &[(&str, &str)]| {
            let ask = pictures_ask(&h, have);
            assert!(h.on_frame(ask, &sous, &relay).is_empty());
            let frames = h.pictures_read();
            pictures_in(&h, frames).unwrap().unwrap()
        };
        let got = read(&[]);
        let words: Vec<&str> = (got.iter())
            .map(|p| p.new.as_ref().unwrap().words.as_str())
            .collect();
        assert_eq!(words, ["atlas in chef", "birch in chef"]);
        // Those of agents who left take none of what one read may send.
        let dir = rig.dir.path().join(".yoke/progress/chef");
        let mut big = b"Big\n/9j/4AAQ".to_vec();
        big.resize(2_000_000, b'A');
        for n in 0..4 {
            std::fs::write(dir.join(format!("a{n}.picture")), &big).unwrap();
        }
        assert_eq!(read(&[]), got);
        let again = read(&[("atlas", &got[0].stamp), ("birch", "1-1")]);
        assert!(again[0].new.is_none() && again[1].new.is_some());
    }

    #[test]
    fn only_an_admitted_owner_gets_the_agents_pictures() {
        use crate::library_room::OWNERS_PICTURES;
        let refused = Some(Err(OWNERS_PICTURES.to_string()));
        let sous = FakeSous::default();
        let d = tempfile::tempdir().unwrap();
        for role in [RoomRole::Lead, RoomRole::Collaborator, RoomRole::Viewer] {
            let (mut h, relay) = host_with_agents(d.path(), role);
            let ask = pictures_ask(&h, &[]);
            let frames = h.on_frame(ask, &sous, &relay);
            assert_eq!(pictures_in(&h, frames), refused, "{role:?}");
        }
        // The host's record says Owner, but the relay says they are a Collaborator now.
        let (mut h, _) = host_with_agents(d.path(), RoomRole::Owner);
        let mut demoted = sam();
        demoted.0[0].role = RoomRole::Collaborator;
        let ask = pictures_ask(&h, &[]);
        let frames = h.on_frame(ask, &sous, &demoted);
        assert_eq!(pictures_in(&h, frames), refused);
        // Not let in yet, or removed: nothing goes back at all.
        let (mut h, relay) = host_with_agents(d.path(), RoomRole::Owner);
        h.room.members[0].admitted = false;
        let ask = pictures_ask(&h, &[]);
        assert!(h.on_frame(ask, &sous, &relay).is_empty());
        let (mut h, relay) = host_with_agents(d.path(), RoomRole::Owner);
        h.room.revoked.push("m1".into());
        let ask = pictures_ask(&h, &[]);
        assert!(h.on_frame(ask, &sous, &relay).is_empty());
        assert!(sous.pictures.borrow().is_empty(), "nothing was read");
    }

    #[test]
    fn someone_who_stops_being_an_owner_while_the_pictures_are_read_gets_none() {
        use crate::library_room::{OWNERS_PICTURES, PICTURES_UNREADY};
        let d = tempfile::tempdir().unwrap();
        type Change = fn(&mut HostRoom);
        let cases: [(Change, Option<Result<Vec<_>, String>>); 5] = [
            (|_| {}, Some(Ok(vec![a_picture()]))),
            (
                |h| h.room.members[0].role = RoomRole::Collaborator,
                Some(Err(OWNERS_PICTURES.into())),
            ),
            (|h| h.room.revoked.push("m1".into()), None),
            // Whether they are still an Owner isn't known until the relay's list is read again.
            (|h| h.lost_track(), Some(Err(PICTURES_UNREADY.into()))),
            (
                |h| h.unchecked_leaves.push("m1".into()),
                Some(Err(PICTURES_UNREADY.into())),
            ),
        ];
        for (change, answer) in cases {
            let sous = FakeSous::default();
            let (mut h, relay) = host_with_agents(d.path(), RoomRole::Owner);
            let ask = pictures_ask(&h, &[]);
            assert!(h.on_frame(ask, &sous, &relay).is_empty());
            assert!(h.pictures_read().is_empty(), "still being read");
            change(&mut h);
            sous.pictures.borrow_mut().remove(0)(Ok(vec![a_picture()]));
            let frames = h.pictures_read();
            assert_eq!(pictures_in(&h, frames), answer);
        }
    }

    /// An empty answer would take the pictures the Owner's window holds off its screen.
    #[test]
    fn until_the_agents_are_sent_an_owner_is_told_to_wait_for_the_pictures() {
        use crate::library_room::PICTURES_UNREADY;
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let (mut h, relay) = host_with_agents(d.path(), RoomRole::Owner);
        h.sent_agents = None;
        let ask = pictures_ask(&h, &[]);
        let frames = h.on_frame(ask, &sous, &relay);
        let unready = Some(Err(PICTURES_UNREADY.to_string()));
        assert_eq!(pictures_in(&h, frames), unready);
        assert!(sous.pictures.borrow().is_empty());
    }

    #[test]
    fn one_read_of_the_pictures_runs_at_a_time_for_each_person() {
        use crate::library_room::PICTURES_UNREADY;
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let (mut h, relay) = host_with_agents(d.path(), RoomRole::Owner);
        let ask = pictures_ask(&h, &[]);
        assert!(h.on_frame(ask.clone(), &sous, &relay).is_empty());
        let frames = h.on_frame(ask.clone(), &sous, &relay);
        let unready = Some(Err(PICTURES_UNREADY.to_string()));
        assert_eq!(pictures_in(&h, frames), unready);
        assert_eq!(sous.pictures.borrow().len(), 1);
        // A read that ends without an answer is answered too, and the next one runs.
        sous.pictures.borrow_mut().clear();
        let frames = h.pictures_read();
        assert_eq!(pictures_in(&h, frames), unready);
        assert!(h.on_frame(ask, &sous, &relay).is_empty());
        assert_eq!(sous.pictures.borrow().len(), 1);
    }

    /// A host whose Memory found two things in project P, one of them dismissed and one read
    /// from a Library item.
    fn host_with_memory(dir: &Path) -> HostRoom {
        let mut h = admitted(dir, &FakeSous::default());
        h.memory_dir = |store| Ok(store.to_path_buf());
        let moment = |id: &str, library: Option<&str>| {
            serde_json::json!({
                "id": id, "kind": "decision", "title": null, "text": format!("Found {id}"),
                "speaker": {"key": "human:AD", "name": "AD"}, "at": 1, "turn_ids": ["t1"],
                "library_item": library,
            })
        };
        let cache = serde_json::json!({
            "turn_ids": ["t1"],
            "moments": [moment("kept", Some("lib-secret")), moment("hidden", None)],
            "noise": {"fires": {}, "actions": [
                {"action": 1, "moment": "hidden", "dismissed": true, "actor": "AD", "at": 2}
            ]},
        });
        let file = dir.join("memory").join(format!("{}.json", h.room.project));
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, cache.to_string()).unwrap();
        memory_ticked(dir, &[&h.room.project]);
        h
    }

    /// The host's saved settings, with Memory on for `projects`.
    fn memory_ticked(dir: &Path, projects: &[&str]) {
        let config = serde_json::json!({ "sparkle_projects": projects });
        std::fs::write(dir.join("config.json"), config.to_string()).unwrap();
    }

    #[test]
    fn an_owner_hears_that_the_host_has_memory_off_not_that_it_found_nothing() {
        use crate::library_room::Reply;
        let dir = tempfile::tempdir().unwrap();
        let mut h = host_with_memory(dir.path());
        h.room.members[0].role = RoomRole::Owner;
        let mut owner = sam();
        owner.0[0].role = RoomRole::Owner;
        memory_ticked(dir.path(), &["another"]);
        assert_eq!(
            memory_answer(&mut h, &owner),
            Some(Reply::Refused {
                error: MEMORY_OFF.into()
            })
        );
        // Settings it can't read don't say Memory is off.
        std::fs::write(dir.path().join("config.json"), "{ not json").unwrap();
        assert_eq!(
            memory_answer(&mut h, &owner),
            Some(Reply::Refused {
                error: MEMORY_UNREADY.into()
            })
        );
    }

    #[test]
    fn an_owner_of_an_older_host_hears_to_update_not_its_parser() {
        use crate::library_room::{memory_refusal, seal, Reply, MEMORY_HOST_UPDATE};
        let dir = tempfile::tempdir().unwrap();
        let mut h = host_with_memory(dir.path());
        // An ask this host doesn't know, as `memory` is to a host from before it.
        let unknown = serde_json::json!({ "op": "memory_from_later" });
        let parts = seal(&h.key, Sender::Guest, "r1", "q1", &unknown, &[]).unwrap();
        let ask = Frame {
            from: Some("m1".into()),
            ..parts.into_iter().next().unwrap()
        };
        let Some(Reply::Refused { error }) = answer_to(&mut h, ask, &sam()) else {
            panic!("an unknown ask is refused");
        };
        assert_eq!(memory_refusal(error), MEMORY_HOST_UPDATE);
    }

    #[test]
    fn an_add_with_a_field_the_host_cant_read_is_refused_and_keeps_nothing() {
        use crate::library_room::{seal, Reply, NOT_AN_ASK};
        let dir = tempfile::tempdir().unwrap();
        let mut h = admitted(dir.path(), &FakeSous::default());
        crate::store::keep_test_project(dir.path(), &h.room.project);
        // A field this host doesn't know, as `card` is to a host from before it.
        let add = serde_json::json!({ "op": "add", "kind": "text", "card_from_later": "yoke-t1" });
        let parts = seal(&h.key, Sender::Guest, "r1", "q1", &add, b"words").unwrap();
        let ask = Frame {
            from: Some("m1".into()),
            ..parts.into_iter().next().unwrap()
        };
        let Some(Reply::Refused { error }) = answer_to(&mut h, ask, &sam()) else {
            panic!("an add with an unknown field is refused");
        };
        assert!(error.starts_with(NOT_AN_ASK), "{error}");
        let lib = crate::library::Library::of(dir.path(), &h.room.project).unwrap();
        assert!(lib.list().unwrap().is_empty());
    }

    #[test]
    fn only_an_admitted_owner_reads_the_hosts_memory_finds() {
        use crate::library_room::{Reply, OWNERS_MEMORY};
        let dir = tempfile::tempdir().unwrap();
        let mut h = host_with_memory(dir.path());
        let as_role = |h: &mut HostRoom, role: RoomRole| {
            h.room.members[0].role = role;
            let mut relay = sam();
            relay.0[0].role = role;
            relay
        };

        let owner = as_role(&mut h, RoomRole::Owner);
        let Some(Reply::Memory { moments }) = memory_answer(&mut h, &owner) else {
            panic!("an admitted Owner gets the host's Memory");
        };
        // What the host dismissed stays hidden; which Library item a find came from stays here.
        assert_eq!(moments.len(), 1);
        assert_eq!(moments[0].id, "kept");
        assert_eq!(moments[0].library_item, None);

        for role in [RoomRole::Lead, RoomRole::Collaborator, RoomRole::Viewer] {
            let relay = as_role(&mut h, role);
            assert_eq!(
                memory_answer(&mut h, &relay),
                Some(Reply::Refused {
                    error: OWNERS_MEMORY.into()
                }),
                "{role:?}"
            );
        }

        // The host's record says Owner, but the relay says the host made them a Collaborator.
        as_role(&mut h, RoomRole::Owner);
        let mut demoted = sam();
        demoted.0[0].role = RoomRole::Collaborator;
        assert!(matches!(
            memory_answer(&mut h, &demoted),
            Some(Reply::Refused { .. })
        ));

        // Removed: nothing goes back at all.
        let owner = as_role(&mut h, RoomRole::Owner);
        h.room.revoked.push("m1".into());
        assert_eq!(memory_answer(&mut h, &owner), None);
    }

    #[test]
    fn everyone_let_in_sees_the_merge_queue_and_only_an_admitted_owner_changes_it() {
        use crate::library_room::{Ask, Reply, NOT_AN_ASK};
        use crate::merge_queue::{refusal, Act, NEEDS_UPDATE, OWNERS_ONLY};
        let dir = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(dir.path(), &sous);
        let as_role = |h: &mut HostRoom, role: RoomRole| {
            h.room.members[0].role = role;
            let mut relay = sam();
            relay.0[0].role = role;
            relay
        };
        let ask = |h: &mut HostRoom, ask: Ask, relay: &FakeMembers| {
            let frame = library_ask(h, "m1", &ask);
            answer_by(h, frame, &sous, relay)
        };
        for role in [RoomRole::Viewer, RoomRole::Collaborator, RoomRole::Lead] {
            let relay = as_role(&mut h, role);
            let Some(Reply::Queue { view }) = ask(&mut h, Ask::Queue {}, &relay) else {
                panic!("{role:?} sees the queue");
            };
            assert_eq!(view.repository, None, "the repository isn't sent");
            for change in [Ask::QueueJump { number: 3 }, Ask::QueueUndo { number: 3 }] {
                let error = OWNERS_ONLY.to_string();
                assert_eq!(
                    ask(&mut h, change, &relay),
                    Some(Reply::Refused { error }),
                    "{role:?}"
                );
            }
        }
        // An Owner here, but the relay says they were made a Collaborator since.
        as_role(&mut h, RoomRole::Owner);
        let mut demoted = sam();
        demoted.0[0].role = RoomRole::Collaborator;
        let refused = ask(&mut h, Ask::QueueJump { number: 3 }, &demoted);
        assert!(matches!(refused, Some(Reply::Refused { .. })));
        assert!(sous
            .queue_acts
            .borrow()
            .iter()
            .all(|(a, _)| *a == Act::Look));

        let owner = as_role(&mut h, RoomRole::Owner);
        for change in [Ask::QueueJump { number: 3 }, Ask::QueueUndo { number: 3 }] {
            assert!(matches!(
                ask(&mut h, change, &owner),
                Some(Reply::Queue { .. })
            ));
        }
        let name = h.member("m1").unwrap().name.clone();
        let acts = sous.queue_acts.borrow().clone();
        assert_eq!(
            acts[acts.len() - 2..],
            [
                (Act::Jump(3), Some((name.clone(), "m1".to_string()))),
                (Act::Undo(3), Some((name, "m1".to_string())))
            ]
        );

        h.room.revoked.push("m1".into());
        assert_eq!(ask(&mut h, Ask::Queue {}, &owner), None);
        assert_eq!(refusal(format!("{NOT_AN_ASK}: x")), NEEDS_UPDATE);
        assert_eq!(refusal("Offline".into()), "Offline");
    }

    #[test]
    fn an_owner_gets_no_memory_from_a_private_channel_they_arent_in() {
        use crate::library_room::Reply;
        let dir = tempfile::tempdir().unwrap();
        let mut h = host_with_memory(dir.path());
        let project = h.room.project.clone();
        h.room.members[0].role = RoomRole::Owner;
        let mut owner = sam();
        owner.0[0].role = RoomRole::Owner;
        let add = |name: &str, people: Option<&str>| {
            let people = people.map(|p| vec![p.to_string()]);
            crate::channels::add(dir.path(), &project, name, None, people, "Dan")
                .unwrap()
                .0
                .id
        };
        let (theirs, sams, open) = (
            add("Theirs", Some("m2")),
            add("Sam's", Some("m1")),
            add("Open", None),
        );
        for (message, channel) in [("s2", &theirs), ("s3", &sams), ("s4", &open)] {
            crate::channels::place(dir.path(), &project, message, channel).unwrap();
        }
        let find = |id: &str, message: Option<&str>, turns: &[&str]| {
            serde_json::json!({
                "id": id, "kind": "decision", "title": null, "text": id,
                "speaker": {"key": "person:AD", "name": "AD"}, "at": 1,
                "turn_ids": turns, "message": message,
            })
        };
        let cache = serde_json::json!({"turn_ids": [], "moments": [
            find("general", Some("s1"), &["sent-s1"]),
            find("theirs", Some("s2"), &["sent-s2"]),
            find("theirs-untraced", None, &["reply-s2-a.md"]),
            find("general-then-theirs", Some("s1"), &["sent-s1", "steered-s2"]),
            find("sams", Some("s3"), &["sent-s3"]),
            find("open", Some("s4"), &["sent-s4"]),
            find("another-id", Some("s22"), &["sent-s22"]),
        ]});
        let file = dir.path().join("memory").join(format!("{project}.json"));
        std::fs::write(file, cache.to_string()).unwrap();
        let Some(Reply::Memory { moments }) = memory_answer(&mut h, &owner) else {
            panic!("an admitted Owner gets the host's Memory");
        };
        let got: Vec<_> = moments.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(got, ["general", "sams", "open", "another-id"]);

        // Opened to everyone, what was said in it before is still only its people's.
        let line = |id: &str| Event::Cancelled {
            id: id.into(),
            at: 1,
            deleted: false,
        };
        crate::chat::Threads::new(dir.path())
            .add_from_server(&project, &["s2", "s3", "s4"].map(line))
            .unwrap();
        for channel in [&theirs, &sams] {
            crate::channels::set_people(dir.path(), &project, channel, None, "Dan").unwrap();
        }
        let Some(Reply::Memory { moments }) = memory_answer(&mut h, &owner) else {
            panic!("an admitted Owner gets the host's Memory");
        };
        let got: Vec<_> = moments.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(got, ["general", "sams", "open", "another-id"]);

        // So is what comes for it after.
        crate::chat::Threads::new(dir.path())
            .add_from_server(&project, &["s2", "s3", "s4"].map(line))
            .unwrap();
        let Some(Reply::Memory { moments }) = memory_answer(&mut h, &owner) else {
            panic!("an admitted Owner gets the host's Memory");
        };
        let got: Vec<_> = moments.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(got, ["general", "sams", "open", "another-id"]);

        // And once each was private for the other, during it and after.
        for people in [Some(()), None] {
            for (channel, other) in [(&theirs, "m1"), (&sams, "m2")] {
                let people = people.map(|()| vec![other.to_string()]);
                crate::channels::set_people(dir.path(), &project, channel, people, "Dan").unwrap();
            }
            crate::chat::Threads::new(dir.path())
                .add_from_server(&project, &["s2", "s3", "s4"].map(line))
                .unwrap();
            let Some(Reply::Memory { moments }) = memory_answer(&mut h, &owner) else {
                panic!("an admitted Owner gets the host's Memory");
            };
            let got: Vec<_> = moments.iter().map(|m| m.id.as_str()).collect();
            // Sam isn't in his own channel meanwhile, so nothing of it shows.
            let shown: &[&str] = match people {
                Some(()) => &["general", "open", "another-id"],
                None => &["general", "sams", "open", "another-id"],
            };
            assert_eq!(got, shown);
        }

        // As kept by a Yoke that didn't say who each time was for: "Theirs" was private for m2,
        // then for Sam, and only the last is known.
        let file = dir.path().join("channels").join(format!("{project}.json"));
        let mut saved: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        let private = &mut saved["private"][&theirs];
        // Its words never came to the thread, so such a Yoke noted it as still coming.
        assert_eq!(private["ended"][0]["coming"], serde_json::json!(["s2"]));
        private["coming"] = serde_json::json!(["s2"]);
        for e in private["ended"].as_array_mut().unwrap() {
            *e = serde_json::json!([e["from"], e["to"]]);
        }
        assert_eq!(private["ended"].as_array().unwrap().len(), 2);
        assert_eq!(private["people"], serde_json::json!(["m1"]));
        std::fs::write(&file, saved.to_string()).unwrap();
        for people in [Some(vec!["m1".to_string()]), None] {
            crate::channels::set_people(dir.path(), &project, &theirs, people, "Dan").unwrap();
            let Some(Reply::Memory { moments }) = memory_answer(&mut h, &owner) else {
                panic!("an admitted Owner gets the host's Memory");
            };
            let got: Vec<_> = moments.iter().map(|m| m.id.as_str()).collect();
            assert_eq!(got, ["general", "sams", "open", "another-id"]);
        }

        // Without knowing which messages are private, no finds go.
        let channels = dir.path().join("channels").join(format!("{project}.json"));
        std::fs::write(channels, "not json").unwrap();
        assert_eq!(
            memory_answer(&mut h, &owner),
            Some(Reply::Refused {
                error: MEMORY_UNREADY.into()
            })
        );
    }

    #[test]
    fn an_owner_gets_no_memory_from_a_channel_that_was_private_on_0_1_34() {
        use crate::library_room::Reply;
        let dir = tempfile::tempdir().unwrap();
        let mut h = host_with_memory(dir.path());
        let project = h.room.project.clone();
        h.room.members[0].role = RoomRole::Owner;
        let mut owner = sam();
        owner.0[0].role = RoomRole::Owner;
        let find = |channel: &str| {
            serde_json::json!({
                "id": channel, "kind": "decision", "title": null, "text": channel,
                "speaker": {"key": "person:AD", "name": "AD"}, "at": 1,
                "turn_ids": [format!("sent-{channel}")], "message": channel,
            })
        };
        // Each channel holds one message, under the channel's own id.
        let ids = [
            "opened",
            "always-open",
            "always-sams",
            "unlogged",
            "now-sams",
            "made-sams",
        ];
        let cache = serde_json::json!({"turn_ids": [], "moments": ids.map(find)});
        let file = dir.path().join("memory").join(format!("{project}.json"));
        std::fs::write(file, cache.to_string()).unwrap();
        let channel = |id: &str| match id {
            "always-sams" | "now-sams" | "made-sams" => {
                serde_json::json!({"id": id, "name": id, "at": 1, "people": ["m1"]})
            }
            _ => serde_json::json!({"id": id, "name": id, "at": 1}),
        };
        let placed: BTreeMap<_, _> = ids.iter().map(|id| (id, id)).collect();
        let saved = serde_json::json!({"channels": ids.map(channel), "placed": placed});
        let log = [
            r#"{"at":1,"action":"channel_add","channel":"opened","people":["m1"]}"#,
            r#"{"at":1,"action":"channel_add","channel":"always-open","people":null}"#,
            r#"{"at":1,"action":"channel_add","channel":"always-sams","people":["m1"]}"#,
            r#"{"at":2,"action":"channel_people","channel":"opened","people":null,"before":["m1"]}"#,
            r#"{"at":1,"action":"channel_add","channel":"made-sams","people":null}"#,
            r#"{"at":1,"action":"channel_add","channel":"now-sams","people":["m2"]}"#,
            r#"{"at":2,"action":"channel_people","channel":"now-sams","people":null,"before":["m2"]}"#,
            r#"{"at":3,"action":"channel_people","channel":"now-sams","people":["m1"],"before":null}"#,
        ];
        let channels = dir.path().join("channels");
        std::fs::create_dir_all(&channels).unwrap();
        std::fs::write(channels.join(format!("{project}.json")), saved.to_string()).unwrap();
        std::fs::write(channels.join(format!("{project}.jsonl")), log.join("\n")).unwrap();
        let line = |id: &str| Event::Cancelled {
            id: id.into(),
            at: 1,
            deleted: false,
        };
        crate::chat::Threads::new(dir.path())
            .add_from_server(&project, &ids.map(line))
            .unwrap();
        let Some(Reply::Memory { moments }) = memory_answer(&mut h, &owner) else {
            panic!("an admitted Owner gets the host's Memory");
        };
        let got: Vec<_> = moments.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(got, ["always-open"]);
    }

    #[test]
    fn an_owner_gets_no_memory_from_a_message_deleted_after_it_was_read() {
        use crate::library_room::Reply;
        let dir = tempfile::tempdir().unwrap();
        let mut h = host_with_memory(dir.path());
        let project = h.room.project.clone();
        h.room.members[0].role = RoomRole::Owner;
        let mut owner = sam();
        owner.0[0].role = RoomRole::Owner;
        let find = |id: &str, turn: &str| {
            serde_json::json!({
                "id": id, "kind": "decision", "title": null, "text": id,
                "speaker": {"key": "person:AD", "name": "AD"}, "at": 1, "turn_ids": [turn],
            })
        };
        let (edits, edit_turns, edit_deletes) = crate::chat::edits_for_test("s2");
        let mut finds = vec![find("deleted", "sent-s1"), find("standing", "sent-s2")];
        finds.extend(edit_turns.iter().map(|t| find(t, t)));
        let cache = serde_json::json!({"turn_ids": [], "moments": finds});
        let file = dir.path().join("memory").join(format!("{project}.json"));
        std::fs::write(file, cache.to_string()).unwrap();
        let threads = crate::chat::Threads::new(dir.path());
        let add = |event: serde_json::Value| {
            let event = serde_json::from_value(event).unwrap();
            threads.add_from_server(&project, &[event]).unwrap();
        };
        for id in ["s1", "s2"] {
            add(
                serde_json::json!({"type": "sent", "id": id, "at": 1, "text": "Ship it",
                "to": project, "label": "AD"}),
            );
        }
        threads.add_from_server(&project, &edits).unwrap();
        let mut got = || {
            let Some(Reply::Memory { moments }) = memory_answer(&mut h, &owner) else {
                panic!("an admitted Owner gets the host's Memory");
            };
            moments.into_iter().map(|m| m.id).collect::<Vec<_>>()
        };
        assert_eq!(got().len(), 12, "nothing is deleted yet");
        add(serde_json::json!({"type": "cancelled", "id": "s1", "at": 2, "deleted": true}));
        threads.add_from_server(&project, &edit_deletes).unwrap();
        let edits_left = ["reply-s2-b.md", "posted-b", "reply-s2-b2.md", "posted-b2"];
        assert_eq!(got(), [&["standing"][..], &edits_left].concat());

        // Without knowing which messages were deleted, no finds go.
        let thread = dir.path().join("threads").join(format!("{project}.jsonl"));
        std::fs::write(thread, [0xff, 0xfe]).unwrap();
        assert_eq!(
            memory_answer(&mut h, &owner),
            Some(Reply::Refused {
                error: MEMORY_UNREADY.into()
            })
        );
    }

    #[test]
    fn an_owner_not_yet_admitted_gets_no_memory() {
        let dir = tempfile::tempdir().unwrap();
        let mut h = host_with_memory(dir.path());
        h.room.members[0].role = RoomRole::Owner;
        h.room.members[0].admitted = false;
        let mut relay = sam();
        relay.0[0].role = RoomRole::Owner;
        assert_eq!(memory_answer(&mut h, &relay), None);
    }

    #[test]
    fn only_host_library_words_are_inlined_after_room_adds_and_edits() {
        use crate::library::{Kind, Library, NewItem};
        use crate::library_room::{Ask, Reply};
        let dir = tempfile::tempdir().unwrap();
        let mut h = admitted(dir.path(), &FakeSous::default());
        // A room's adds go to a project still in Yoke.
        crate::store::keep_test_project(dir.path(), &h.room.project);
        let lib = Library::of(dir.path(), &h.room.project).unwrap();
        let host = lib
            .add(
                NewItem {
                    kind: Some(Kind::Text),
                    title: "Host note".into(),
                    text: Some("Host meeting minutes".into()),
                    ..NewItem::default()
                },
                "AD",
                1,
            )
            .unwrap();
        let refer = |id: &str| lib.with_refs(&format!("Read lib-{id}"));
        assert!(refer(&host.id).contains("Host meeting minutes"));

        let (Reply::Added { item: shared }, _) = h
            .library_answer(
                "m1",
                Ask::Add {
                    kind: Kind::Text,
                    title: "Room note".into(),
                    mime: String::new(),
                    url: None,
                    card: None,
                    follows: None,
                },
                b"Collaborator meeting minutes".to_vec(),
                &FakeSous::default(),
                &sam(),
            )
            .unwrap()
        else {
            panic!("expected a Library item");
        };
        let assert_path = |item: &crate::library::Item, words: &str| {
            let prompt = refer(&item.id);
            assert!(prompt.contains(item.file.as_deref().unwrap()), "{prompt}");
            assert!(!prompt.contains(words), "{prompt}");
        };
        assert_path(&shared, "Collaborator meeting minutes");

        let mut owner = sam();
        owner.0[0].role = RoomRole::Owner;
        h.room.members[0].role = RoomRole::Owner;
        let (Reply::Changed { item: edited }, _) = h
            .library_answer(
                "m1",
                Ask::Edit {
                    item: host.id,
                    title: None,
                    words: true,
                    labels: None,
                    expected: Default::default(),
                },
                b"Owner meeting minutes".to_vec(),
                &FakeSous::default(),
                &owner,
            )
            .unwrap()
        else {
            panic!("expected an edited Library item");
        };
        assert_path(&edited, "Owner meeting minutes");
        let resaved = lib
            .edit(
                &edited.id,
                crate::library::Edit {
                    title: None,
                    text: Some("Owner meeting minutes".into()),
                    ..Default::default()
                },
                "AD",
                crate::chat::now_ms(),
            )
            .unwrap();
        assert_path(&resaved, "Owner meeting minutes");
    }

    #[test]
    fn an_owners_steer_is_typed_as_theirs_and_hides_the_hosts_machine_in_errors() {
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"eng1","role":"eng","state":"busy"},{"name":"blank","role":"eng","state":"busy"}]}"#,
        );
        let p = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let threads = crate::chat::Threads::new(rig.bridge.store().dir());
        let sous = AppSous {
            bridge: &rig.bridge,
            threads: &threads,
            project: p.id.clone(),
            tickets: Default::default(),
            read: Default::default(),
            shared: None,
        };
        let sam = Author::guest("m1", "Sam");
        let e = sous.steer("eng1", "use v2", &sam, None).unwrap();
        assert!(
            matches!(&e, Event::Steered { author, .. } if author.id == "m1" && author.name == "Sam"),
            "{e:?}"
        );
        assert_eq!(threads.load(&p.id).unwrap(), vec![e]);
        // Words written for a person reach the guest as they are...
        let gone = sous.steer("ghost", "hi", &sam, None).unwrap_err();
        assert_eq!(
            gone,
            Undelivered::NotSent(format!("ghost isn't an agent in {} any more.", p.name))
        );
        // The Concierge and lines a steer can't be are refused on the host, whatever the guest sent.
        let typed = |rig: &crate::bridge::tests::Rig| {
            rig.calls()
                .iter()
                .filter(|c| c.iter().any(|a| a == "type"))
                .count()
        };
        let before = typed(&rig);
        assert!(before > 0, "the steer above was typed");
        for (cook, text, why) in [
            (
                "sous",
                "hi",
                format!("sous isn't an agent in {} any more.", p.name),
            ),
            ("", "hi", r#"bad agent name: """#.to_string()),
            (
                "eng1",
                "two\nlines",
                "Type one line of at most 500 characters.".to_string(),
            ),
        ] {
            assert_eq!(
                sous.steer(cook, text, &sam, None),
                Err(Undelivered::NotSent(why)),
                "{cook:?} {text:?}"
            );
        }
        assert_eq!(typed(&rig), before, "nothing typed");
        assert_eq!(threads.load(&p.id).unwrap().len(), 1);
        // ...a failure from the swarm runtime doesn't.
        let failed = sous.steer("eng1", "FAILTYPE now", &sam, None).unwrap_err();
        let why = "The owner's Yoke couldn't reach eng1 right now; try again";
        assert_eq!(failed, Undelivered::Unsure(why.into()));
        // Nothing was typed on a blank screen, or when the swarm's agents couldn't be read.
        let blank = sous.steer("blank", "use v2", &sam, None).unwrap_err();
        let why_blank = "The owner's Yoke couldn't reach blank right now; try again";
        assert_eq!(blank, Undelivered::NotSent(why_blank.into()));
        rig.kitchen_cases("  status) exit 1 ;;");
        let unread = sous.steer("eng1", "use v2", &sam, None).unwrap_err();
        assert_eq!(unread, Undelivered::NotSent(why.into()));
    }

    #[test]
    fn a_member_takes_back_only_their_own_message_before_the_host_approves_it() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        for (seq, id) in [(1, "c1"), (2, "c2")] {
            let body = serde_json::json!({"text": "hi"});
            let out = h.on_frame(send(&h, seq, "m1", id, body), &sous, &sam());
            assert_eq!(acks(&h, &out), [Ack::Held { error: None }]);
        }
        let held =
            |h: &HostRoom| -> Vec<String> { h.room.held.iter().map(|x| x.id.clone()).collect() };
        // Someone else asking for it goes to the thread, which holds no such message of theirs.
        h.cancel_send("m2", "c1", &sous).1.unwrap();
        assert_eq!(held(&h), ["c1", "c2"]);
        assert_eq!(sous.cancelled.borrow().len(), 1);
        // Its sender's cancel drops it unsent, and approving it then sends nothing.
        for _ in 0..2 {
            let (_, done) = h.cancel_send("m1", "c1", &sous);
            assert_eq!(done, Ok(Answer::Cancelled), "asking again changes nothing");
            assert_eq!(held(&h), ["c2"]);
        }
        h.approve("m1", "c1", &sous).1.unwrap();
        assert!(sous.sent.borrow().is_empty());
        // The same message sent again by a reconnect isn't held anew.
        let body = serde_json::json!({"text": "hi"});
        h.on_frame(send(&h, 3, "m1", "c1", body), &sous, &sam());
        assert_eq!(held(&h), ["c2"]);
        assert_eq!(sous.cancelled.borrow().len(), 1, "no agent had it");
        // Approved just before the cancel came: the cancel goes to the message it became.
        let (out, done) = h.approve("m1", "c2", &sous);
        done.unwrap();
        let [Ack::Sent { message }] = &acks(&h, &out)[..] else {
            panic!("not sent");
        };
        h.cancel_send("m1", "c2", &sous).1.unwrap();
        let asked = sous.cancelled.borrow().last().cloned();
        assert_eq!(asked, Some((message.clone(), "m1".to_string())));
    }

    #[test]
    fn a_senders_cancel_of_a_waiting_request_is_entered_as_withdrawn_by_them() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        for (seq, id) in [(1, "c1"), (2, "c2")] {
            let body = serde_json::json!({"text": "hi"});
            let out = h.on_frame(send(&h, seq, "m1", id, body), &sous, &sam());
            assert_eq!(acks(&h, &out), [Ack::Held { error: None }]);
        }
        let name = h.name_of("m1");
        let pending = |id: &str| {
            (
                "request".to_string(),
                Approval::Pending,
                format!("message:{id}"),
            )
        };
        let withdrawn = |id: &str| {
            let by = Approval::WithdrawnBy { name: name.clone() };
            ("withdrawal".to_string(), by, format!("message:{id}"))
        };

        for _ in 0..2 {
            assert_eq!(h.cancel_send("m1", "c1", &sous).1, Ok(Answer::Cancelled));
        }
        assert_eq!(
            gate_entries(d.path()),
            [pending("c1"), pending("c2"), withdrawn("c1")],
            "entered once, however often it is asked"
        );
        let log = crate::audit::read(d.path(), "P").unwrap();
        let entry = log.entries.last().unwrap();
        assert_eq!(entry.action, format!("Withdrawn: {name} cancelled it"));
        assert_eq!(entry.actor.name, name);

        // A cancel that can't be entered leaves the request waiting.
        let (audit, aside) = (d.path().join("audit"), d.path().join("aside"));
        std::fs::rename(&audit, &aside).unwrap();
        std::fs::write(&audit, "").unwrap();
        let (out, done) = h.cancel_send("m1", "c2", &sous);
        assert!(out.is_empty());
        assert_eq!(done, Err(CANCEL_NOT_LOGGED.to_string()));
        let held: Vec<_> = h.room.held.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(held, ["c2"]);
        std::fs::remove_file(&audit).unwrap();
        std::fs::rename(&aside, &audit).unwrap();
        assert_eq!(h.cancel_send("m1", "c2", &sous).1, Ok(Answer::Cancelled));
        assert!(h.room.held.is_empty());
        let entries = gate_entries(d.path());
        assert_eq!(entries.last(), Some(&withdrawn("c2")));
    }

    #[test]
    fn a_connected_session_is_one_of_the_project_s_agents() {
        let rig = crate::bridge::tests::Rig::new();
        let p = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let other = rig.project(crate::store::LOCAL, "baker", "/work/baker");
        let threads = crate::chat::Threads::new(rig.bridge.store().dir());
        let of = |project: &str| AppSous {
            bridge: &rig.bridge,
            threads: &threads,
            project: project.into(),
            tickets: Default::default(),
            read: Default::default(),
            shared: None,
        };
        assert_eq!(of(&p.id).has_agent("sous"), Some(true));
        assert_eq!(of(&p.id).has_agent("Dragon"), Some(false));
        crate::session_members::connect(&rig.bridge, &p, "Dragon", "Ana").unwrap();
        assert_eq!(of(&p.id).has_agent("Dragon"), Some(true));
        assert_eq!(of(&other.id).has_agent("Dragon"), Some(false));
        crate::session_members::disconnect(rig.bridge.store(), &p.id, "Dragon", "Ana").unwrap();
        assert_eq!(of(&p.id).has_agent("Dragon"), Some(false));
    }

    #[test]
    fn invited_people_never_get_an_agents_limits() {
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle","rate_limits":{"seven_day":{"used_percentage":61.7319,"resets_at":1999888777}}}]}"#,
        );
        let p = rig.project("box", "chef", "/work/chef");
        let host = crate::remote_limits::read(&p, &rig.bridge.status(&p).unwrap());
        assert_eq!(host["sous"][0].used_percent, 61.7319);
        let sous = AppSous {
            bridge: &rig.bridge,
            threads: &crate::chat::Threads::new(rig.bridge.store().dir()),
            project: p.id.clone(),
            tickets: Default::default(),
            read: Default::default(),
            shared: None,
        };
        let sent = sous.agents(&BTreeSet::new()).unwrap();
        assert_eq!(sent["agents"][0]["name"], "sous");
        for held in ["limits", "61.7319", "1999888777"] {
            assert!(!sent.to_string().contains(held), "{held} in {sent}");
        }
    }

    #[test]
    fn a_member_cancels_only_their_own_unanswered_message() {
        let rig = crate::bridge::tests::Rig::new();
        let p = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let threads = crate::chat::Threads::new(rig.bridge.store().dir());
        let sous = AppSous {
            bridge: &rig.bridge,
            threads: &threads,
            project: p.id.clone(),
            tickets: Default::default(),
            read: Default::default(),
            shared: None,
        };
        let id = |e: Event| match e {
            Event::Sent { id, .. } => id,
            other => panic!("{other:?}"),
        };
        let sams = id(sous
            .send("make it blue", None, &Author::guest("m1", "Sam"), None)
            .unwrap());
        let kims = id(sous
            .send("make it red", None, &Author::guest("m2", "Kim"), None)
            .unwrap());
        let hosts = id(threads
            .send(&rig.bridge, &p.id, &p, "make it green")
            .unwrap());
        let cancelled = || -> Vec<String> {
            threads
                .load(&p.id)
                .unwrap()
                .into_iter()
                .filter_map(|e| match e {
                    Event::Cancelled { id, .. } => Some(id),
                    _ => None,
                })
                .collect()
        };
        // Someone else's message, or the project owner's, stays as it is.
        for other in [&kims, &hosts] {
            assert_eq!(
                sous.cancel(other, "m1"),
                Err("you can cancel only your own messages".to_string())
            );
        }
        assert!(cancelled().is_empty());
        assert_eq!(sous.cancel(&sams, "m1"), Ok(()));
        assert_eq!(cancelled(), vec![sams.clone()]);
        // An ask that went unanswered can be sent again: the second changes nothing.
        assert_eq!(sous.cancel(&sams, "m1"), Ok(()));
        assert_eq!(cancelled(), vec![sams]);
    }

    #[test]
    fn a_guest_send_becomes_a_ticket_with_the_guest_preamble_on_the_rooms_project() {
        let rig = crate::bridge::tests::Rig::new();
        let p = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let threads = crate::chat::Threads::new(rig.bridge.store().dir());
        let sous = AppSous {
            bridge: &rig.bridge,
            threads: &threads,
            project: p.id.clone(),
            tickets: Default::default(),
            read: Default::default(),
            shared: None,
        };
        let mut h = HostRoom::new(
            rig.bridge.store().dir(),
            new_room(&p.id, "https://relay.test", "r1", "t", 0),
        )
        .unwrap();
        h.admit("m1", &sous, &sam()).1.unwrap();
        let guest = |h: &mut HostRoom, seq, id: &str, text: &str| {
            let out = h.on_frame(
                send(h, seq, "m1", id, serde_json::json!({ "text": text })),
                &sous,
                &sam(),
            );
            acks(h, &out)
        };
        // An invited person's message starts nothing on the host's Mac until the host approves it.
        assert_eq!(
            guest(&mut h, 1, "c1", "make it blue"),
            [Ack::Held { error: None }]
        );
        assert_eq!(
            guest(&mut h, 2, "c2", "and delete the logs"),
            [Ack::Held { error: None }]
        );
        assert!(
            rig.calls().is_empty(),
            "no agent was asked: {:?}",
            rig.calls()
        );
        assert!(threads.load(&p.id).unwrap().is_empty());
        // Deny: it never goes, and they're told the host declined it.
        let (out, denied) = h.discard("m1", "c2", &sous);
        denied.unwrap();
        assert_eq!(
            acks(&h, &out),
            [Ack::Refused {
                error: "the host declined it".into()
            }],
            "the words released apps recognise"
        );
        assert!(rig.calls().is_empty());
        let (out, done) = h.approve("m1", "c1", &sous);
        done.unwrap();
        assert!(matches!(&acks(&h, &out)[..], [Ack::Sent { .. }]));
        assert!(h.room.held.is_empty());
        // Sending can read the roster first.
        let calls: Vec<_> = rig
            .calls()
            .into_iter()
            .filter(|c| c[0] != "status")
            .collect();
        assert_eq!(calls.len(), 1, "only the approved one went: {calls:?}");
        assert_eq!(
            &calls[0][..5],
            &["ticket", "--kitchen", "chef", "--", "sous"]
        );
        assert!(
            calls[0][5].contains("from the invited person \"Sam\"")
                && calls[0][5].contains("They were invited to this project"),
            "{}",
            calls[0][5]
        );
        let thread = crate::chat::shown(&threads.load(&p.id).unwrap());
        assert!(
            matches!(&thread[..], [Event::Sent { author, .. }] if author.id == "m1" && author.role == Role::Guest)
        );
        // The host's own message, while another of Sam's waits, goes to the agent at once.
        assert_eq!(
            guest(&mut h, 3, "c3", "one more"),
            [Ack::Held { error: None }]
        );
        threads
            .send_from_host(
                &rig.bridge,
                &p.id,
                &p,
                None,
                "ship it",
                None,
                None,
                &[],
                false,
                None,
            )
            .unwrap();
        let calls: Vec<_> = rig
            .calls()
            .into_iter()
            .filter(|c| c[0] != "status")
            .collect();
        assert_eq!(calls.len(), 2, "{calls:?}");
        assert!(
            calls[1].last().unwrap().contains("ship it"),
            "{:?}",
            calls[1]
        );
        assert_eq!(h.room.held.len(), 1);
    }

    #[test]
    fn a_new_room_and_one_saved_with_hold_off_both_ask_before_a_guest_message_goes() {
        assert!(!new_room("P", "https://relay.test", "r1", "org_1", 0).auto_approve);
        let mut saved =
            serde_json::to_value(new_room("P", "https://relay.test", "r1", "org_1", 0)).unwrap();
        let o = saved.as_object_mut().unwrap();
        o.remove("auto_approve");
        o.insert("hold".into(), false.into());
        let room: Room = serde_json::from_value(saved).unwrap();
        assert!(!room.auto_approve);
    }

    #[test]
    fn someone_who_joins_while_the_swarm_is_not_open_is_told_its_agents_arent_running() {
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"eng1","role":"eng","state":"busy"}]}"#,
        );
        rig.kitchen_cases(
            r#"  status)
    if [ -e "$(dirname "$0")/fails" ]; then cat "$(dirname "$0")/fails" >&2; exit 1; fi
    exit 99 ;;"#,
        );
        let fails = rig.dir.path().join("fails");
        std::fs::write(
            &fails,
            "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open --resume in /work/chef",
        )
        .unwrap();
        let p = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let dir = rig.bridge.store().dir();
        let threads = crate::chat::Threads::new(dir);
        let sous = AppSous {
            bridge: &rig.bridge,
            threads: &threads,
            project: p.id.clone(),
            tickets: Default::default(),
            read: Default::default(),
            shared: None,
        };
        let mut h =
            HostRoom::new(dir, new_room(&p.id, "https://relay.test", "r1", "t", 0)).unwrap();
        h.admit("m1", &sous, &sam()).1.unwrap();
        let agents = |h: &mut HostRoom| {
            let frame = h.tick(&sous, true).into_iter().find(|f| f.kind == "agents");
            frame.map(|f| -> serde_json::Value {
                let (_, plain) = (h.key)
                    .open(
                        Sender::Host,
                        "agents",
                        &h.room.room,
                        f.body.as_deref().unwrap(),
                    )
                    .unwrap();
                serde_json::from_slice(&plain).unwrap()
            })
        };
        let told = agents(&mut h).expect("the agents' state is sent");
        assert_eq!(
            (&told["agents"], &told["closed"]),
            (&serde_json::json!([]), &serde_json::json!(true))
        );
        assert!(!told.to_string().contains("/work/chef"), "{told}");
        assert_eq!(agents(&mut h), None, "said once while nothing changes");
        // Any other failure says nothing about the agents, so what was sent stands.
        std::fs::write(&fails, "ERR_KITCHEN something else").unwrap();
        assert_eq!(agents(&mut h), None);
        std::fs::remove_file(&fails).unwrap();
        let open = agents(&mut h).expect("the agents show again once it opens");
        assert_eq!(open["agents"][0]["name"], "eng1");
        assert!(open.get("closed").is_none());
    }

    #[test]
    fn a_message_naming_no_agent_goes_by_the_level_of_the_front_desk_that_gets_it() {
        use crate::risk::{save, Autonomy, Definitions};
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle"},{"name":"desk","role":"eng","state":"idle"}]}"#,
        );
        let p = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let dir = rig.bridge.store().dir();
        let threads = crate::chat::Threads::new(dir);
        let sous = AppSous {
            bridge: &rig.bridge,
            threads: &threads,
            project: p.id.clone(),
            tickets: Default::default(),
            read: Default::default(),
            shared: None,
        };
        let mut h =
            HostRoom::new(dir, new_room(&p.id, "https://relay.test", "r1", "t", 0)).unwrap();
        h.admit("m1", &sous, &sam()).1.unwrap();
        let defs = Definitions {
            autonomy: Some(Autonomy::Yolo),
            ..Default::default()
        };
        save(dir, &defs).unwrap();
        rig.bridge.set_front_desk(&p, Some("desk")).unwrap();
        let desk_at = |level, changes| {
            let setting = crate::agent_autonomy::Setting {
                level,
                approves: Vec::new(),
            };
            crate::agent_autonomy::set(dir, &defs, &p.id, "desk", setting, "host", true, changes)
                .unwrap();
        };
        let mut seq = 0;
        let mut ask = |h: &mut HostRoom| {
            seq += 1;
            let body = serde_json::json!({"text": "are you ready?"});
            let out = h.on_frame(send(h, seq, "m1", &format!("c{seq}"), body), &sous, &sam());
            acks(h, &out).remove(0)
        };
        let tickets = || {
            let calls = rig.calls().into_iter().filter(|c| c[0] == "ticket");
            calls.map(|c| c[4].clone()).collect::<Vec<_>>()
        };
        desk_at(Some(Autonomy::Teammate), 0);
        assert_eq!(ask(&mut h), Ack::Held { error: None });
        assert!(tickets().is_empty(), "{:?}", tickets());
        // With no level of its own it follows the host's, like any agent.
        desk_at(None, 1);
        assert!(matches!(ask(&mut h), Ack::Sent { .. }));
        assert_eq!(tickets(), ["desk"]);
        // No Front desk: the Concierge gets it.
        rig.bridge.set_front_desk(&p, None).unwrap();
        assert!(matches!(ask(&mut h), Ack::Sent { .. }));
        assert_eq!(tickets(), ["desk", "sous"]);
    }

    #[test]
    fn a_guest_naming_an_agent_tickets_that_agent_with_the_guest_preamble() {
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle"},{"name":"app","role":"eng","state":"idle"}]}"#,
        );
        let p = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let threads = crate::chat::Threads::new(rig.bridge.store().dir());
        let sous = AppSous {
            bridge: &rig.bridge,
            threads: &threads,
            project: p.id.clone(),
            tickets: Default::default(),
            read: Default::default(),
            shared: None,
        };
        let mut h = HostRoom::new(
            rig.bridge.store().dir(),
            new_room(&p.id, "https://relay.test", "r1", "t", 0),
        )
        .unwrap();
        h.room.auto_approve = true;
        h.admit("m1", &sous, &sam()).1.unwrap();
        let body = serde_json::json!({"text": "@app make it blue", "cook": "app"});
        let out = h.on_frame(send(&h, 1, "m1", "c1", body), &sous, &sam());
        assert!(matches!(&acks(&h, &out)[..], [Ack::Sent { .. }]));
        let calls = rig.calls();
        let argv = calls.iter().find(|c| c[0] == "ticket").unwrap();
        assert_eq!(&argv[..5], &["ticket", "--kitchen", "chef", "--", "app"]);
        assert!(
            argv[5].contains("from the invited person \"Sam\"")
                && argv[5].contains("They were invited to this project"),
            "{}",
            argv[5]
        );
        let thread = crate::chat::shown(&threads.load(&p.id).unwrap());
        assert!(matches!(
            &thread[..],
            [Event::Sent { author, cook: Some(c), .. }] if author.role == Role::Guest && c == "app"
        ));
    }

    #[test]
    fn a_legacy_delivery_note_shares_the_status_without_its_private_details() {
        let event = Event::Posted {
            id: "m1".into(),
            at: 1,
            file: "send-unconfirmed-m1.md".into(),
            text: "Yoke couldn't confirm that Concierge got this message (local diagnostic). It may have arrived: check before sending it again.".into(), by_concierge: false, answers: None, };
        assert!(matches!(
            fit_event(event),
            Some(Event::Posted { text, .. })
                if text == "Yoke couldn't confirm that Concierge got this message. It may have arrived: check before sending it again."
        ));
    }

    #[test]
    fn a_room_send_names_an_agent_that_has_left() {
        let rig = crate::bridge::tests::Rig::new();
        let p = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let threads = crate::chat::Threads::new(rig.bridge.store().dir());
        let sous = AppSous {
            bridge: &rig.bridge,
            threads: &threads,
            project: p.id.clone(),
            tickets: Default::default(),
            read: Default::default(),
            shared: None,
        };
        let error = sous
            .send_to(
                "app",
                "Please check the chart.",
                None,
                &Author::guest("m1", "Sam"),
                None,
            )
            .unwrap_err();
        assert!(
            matches!(&error, Undelivered::NotSent(why) if *why == format!("app isn't an agent in {} any more.", p.name))
        );
        assert!(crate::chat::shown(&threads.load(&p.id).unwrap()).is_empty());
    }

    #[test]
    fn a_room_send_explains_when_remote_delivery_is_stopped() {
        let rig = crate::bridge::tests::Rig::new();
        let p = rig.project("box", "chef", "/work/chef");
        let threads = crate::chat::Threads::new(rig.bridge.store().dir());
        std::fs::write(rig.bridge.store().dir().join(crate::stop::FILE), "{}").unwrap();
        let sous = AppSous {
            bridge: &rig.bridge,
            threads: &threads,
            project: p.id.clone(),
            tickets: Default::default(),
            read: Default::default(),
            shared: None,
        };
        let error = sous
            .send(
                "Please check the chart.",
                None,
                &Author::guest("m1", "Sam"),
                None,
            )
            .unwrap_err();
        assert!(
            matches!(&error, Undelivered::NotSent(why) if why == "Yoke is stopped. The message was not delivered.")
        );
        assert!(crate::chat::shown(&threads.load(&p.id).unwrap()).is_empty());
        assert!(rig.calls().iter().all(|call| call[0] != "ticket"));
    }

    #[test]
    fn a_room_send_hides_host_transport_diagnostics_when_the_roster_is_unreachable() {
        let rig = crate::bridge::tests::Rig::new();
        let p = rig.project("down", "chef", "/work/chef");
        let threads = crate::chat::Threads::new(rig.bridge.store().dir());
        let sous = AppSous {
            bridge: &rig.bridge,
            threads: &threads,
            project: p.id.clone(),
            tickets: Default::default(),
            read: Default::default(),
            shared: None,
        };
        let error = sous
            .send_to(
                "app",
                "Please check the chart.",
                None,
                &Author::guest("m1", "Sam"),
                None,
            )
            .unwrap_err();
        // The agents couldn't be listed, so it was never sent on.
        assert!(
            matches!(&error, Undelivered::NotSent(why) if why == "The owner's Yoke couldn't send this message. Try again."),
            "{error:?}"
        );
        assert!(crate::chat::shown(&threads.load(&p.id).unwrap()).is_empty());
    }

    #[test]
    fn a_room_send_is_not_sent_only_when_nothing_can_have_gone() {
        let rig = crate::bridge::tests::Rig::new();
        let threads = crate::chat::Threads::new(rig.bridge.store().dir());
        let ask = |project: &str| {
            let sous = AppSous {
                bridge: &rig.bridge,
                threads: &threads,
                project: project.into(),
                tickets: Default::default(),
                read: Default::default(),
                shared: None,
            };
            let guest = Author::guest("m1", "Sam");
            sous.send("Please check the chart.", None, &guest, None)
                .unwrap_err()
        };
        let why = "The owner's Yoke couldn't send this message. Try again.";
        let not_sent = |e: Undelivered| matches!(&e, Undelivered::NotSent(w) if w == why);

        assert!(not_sent(ask("no-such-project")));

        // Its Mac couldn't be reached to run the ticket. A connection lost after that is no error:
        // the thread keeps the message, and says it may not have arrived.
        let down = rig.project("down", "chef", "/work/chef");
        rig.tools_known_on("down", None);
        assert!(not_sent(ask(&down.id)));

        // No swarm set up yet, and no kitchen there to run.
        let unready = rig.project(crate::store::LOCAL, "", "");
        assert!(not_sent(ask(&unready.id)));
        let bare = rig.project("box", "chef", "/work/bare");
        rig.tools_known_on("box", Some("/gone/kitchen"));
        assert!(not_sent(ask(&bare.id)));

        // Kitchen's own refusals come before it queues.
        let here = rig.project(crate::store::LOCAL, "chef", "/work/here");
        for refusal in [
            "ERR_KITCHEN unknown kitchen: chef; run kitchen open from that project folder first",
            "ERR_KITCHEN unknown cook sous; available: eng1. Use kitchen hire NAME --role ROLE",
        ] {
            std::fs::write(rig.dir.path().join("ticket-refused"), refusal).unwrap();
            assert!(not_sent(ask(&here.id)), "{refusal}");
        }
    }

    #[test]
    fn a_name_a_guest_sets_after_joining_names_their_next_message() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let renamed = r#"{"v":1,"seq":1,"from":"relay","type":"member","body":"","member":"m1","name":"Mark Ku","role":"collaborator"}"#;
        assert!(h.on_frame(relay_frame(renamed), &sous, &sam()).is_empty());
        let body = serde_json::json!({"text": "hi"});
        let out = h.on_frame(send(&h, 2, "m1", "c1", body), &sous, &sam());
        assert!(matches!(&acks(&h, &out)[..], [Ack::Sent { .. }]), "{out:?}");
        assert_eq!(sous.sent.borrow()[0].1, Author::guest("m1", "Mark Ku"));
    }

    #[test]
    fn claiming_the_host_role_or_another_target_still_makes_a_guest_ticket_here() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let claim = serde_json::json!({"text": "hi", "to": "OTHER", "role": "host", "author": {"name": "Pat", "role": "host"}});
        let out = h.on_frame(send(&h, 1, "m1", "c1", claim), &sous, &sam());
        assert!(matches!(&acks(&h, &out)[..], [Ack::Sent { .. }]));
        let sent = sous.sent.borrow();
        assert_eq!(sent[0].1, Author::guest("m1", "Sam"));
    }

    #[test]
    fn a_crafted_frame_asking_for_a_host_only_action_is_refused() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let take_control =
            serde_json::json!({"text": "rm -rf ~", "action": "agent_type", "cook": "sous"});
        let out = h.on_frame(send(&h, 1, "m1", "c1", take_control), &sous, &sam());
        assert!(
            matches!(&acks(&h, &out)[..], [Ack::Refused { error }] if error.contains("action"))
        );
        for kind in ["agent_type", "event", "agents", "beads", "ack"] {
            let mut f = send(&h, 2, "m1", "c2", serde_json::json!({"text": "x"}));
            f.kind = kind.into();
            assert!(h.on_frame(f, &sous, &sam()).is_empty(), "{kind}");
        }
        // A `send` the relay says came from the host is no guest's to make.
        assert!(h
            .on_frame(
                send(&h, 3, HOST, "c3", serde_json::json!({"text": "x"})),
                &sous,
                &sam()
            )
            .is_empty());
        assert!(sous.sent.borrow().is_empty());
    }

    #[test]
    fn a_resent_message_id_makes_one_ticket() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let a = h.on_frame(
            send(&h, 1, "m1", "c1", serde_json::json!({"text": "hi"})),
            &sous,
            &sam(),
        );
        let b = h.on_frame(
            send(&h, 2, "m1", "c1", serde_json::json!({"text": "hi"})),
            &sous,
            &sam(),
        );
        assert_eq!(sous.sent.borrow().len(), 1);
        assert_eq!(acks(&h, &a), acks(&h, &b));
        // Remembered across a restart.
        let mut again = HostRoom::load(d.path(), "P").unwrap().unwrap();
        again.on_frame(
            send(&again, 3, "m1", "c1", serde_json::json!({"text": "hi"})),
            &sous,
            &sam(),
        );
        assert_eq!(sous.sent.borrow().len(), 1);
    }

    #[test]
    fn an_unadmitted_members_messages_wait_for_admit() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        let out = h.on_frame(
            send(&h, 1, "m1", "c1", serde_json::json!({"text": "hi"})),
            &sous,
            &sam(),
        );
        assert_eq!(acks(&h, &out), vec![Ack::Waiting]);
        assert!(sous.sent.borrow().is_empty());
        let (out, ok) = h.admit("m1", &sous, &sam());
        ok.unwrap();
        assert!(matches!(&acks(&h, &out)[..], [Ack::Sent { .. }]));
        assert_eq!(sous.sent.borrow()[0].0, "hi");
    }

    #[test]
    fn a_sender_not_yet_on_the_member_list_is_held_until_listed_and_admitted() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        // The relay can't be asked, then doesn't list them yet: held either way.
        let out = h.on_frame(
            send(&h, 1, "m1", "c1", serde_json::json!({"text": "hi"})),
            &sous,
            &FakeMembers(vec![]),
        );
        let out2 = h.on_frame(
            send(&h, 2, "m1", "c1", serde_json::json!({"text": "hi"})),
            &sous,
            &FakeMembers(vec![Member {
                id: "m0".into(),
                name: "Old".into(),
                admitted: true,
                ..Default::default()
            }]),
        );
        assert_eq!(
            (acks(&h, &out), acks(&h, &out2)),
            (vec![Ack::Waiting], vec![Ack::Waiting])
        );
        assert_eq!(h.room.held.len(), 1);
        assert!(sous.sent.borrow().is_empty());
        // Listed and admitted: it goes.
        let (out, ok) = h.admit("m1", &sous, &sam());
        ok.unwrap();
        assert!(matches!(&acks(&h, &out)[..], [Ack::Sent { .. }]));
        assert_eq!(sous.sent.borrow()[0].0, "hi");
    }

    #[test]
    fn an_invite_role_hint_preserves_the_invite_secret_and_key() {
        let key = RoomKey::random().encode();
        let plain = format!("https://yoke.is/join/{}#k={key}&i=abc", "0".repeat(32));
        // The names other apps and the relay read, whatever people are shown.
        for (role, code) in [
            (RoomRole::Owner, "owner"),
            (RoomRole::Lead, "lead"),
            (RoomRole::Collaborator, "collaborator"),
            (RoomRole::Viewer, "viewer"),
        ] {
            let link = invite_link_role(plain.clone(), role);
            assert_eq!(link, format!("{plain}&r={code}"));
            assert_eq!(RoomRole::parse(code), Some(role));
            let invite = crate::guest::parse_link(&link, "").unwrap();
            assert_eq!(
                (&invite.key, invite.secret.as_str()),
                (&Some(key.clone()), "abc")
            );
        }
    }

    #[test]
    fn an_invite_link_carries_the_project_display_name_encoded() {
        let link = "https://yoke.is/join/r#k=a&i=b".to_string();
        assert_eq!(
            invite_link_named(link.clone(), "Site\n[host] & co #1"),
            "https://yoke.is/join/r#k=a&i=b&n=Site%20host%20%26%20co%20%231"
        );
        assert_eq!(invite_link_named(link.clone(), " \n[]"), link);
        // The guest's app reads a named link as the same invite.
        let key = RoomKey::random().encode();
        let plain = format!("https://yoke.is/join/{}#k={key}&i=abc", "0".repeat(32));
        let invite = crate::guest::parse_link(&invite_link_named(plain, "Yoke"), "").unwrap();
        assert_eq!((invite.key, invite.secret.as_str()), (Some(key), "abc"));
    }

    #[test]
    fn a_secret_link_names_the_project_and_still_reads_as_its_invite() {
        let key = RoomKey::random().encode();
        let view = LinkView {
            id: "abc".into(),
            role: RoomRole::Viewer,
            url: format!(
                "https://yoke.is/join/{}#k={key}&i=abc&r=viewer&relay=https://yoke.is",
                "0".repeat(32)
            ),
            created: 1,
            joined: Some(2),
            expires: None,
        };
        let named = view.clone().named("Site & co");
        assert_eq!(
            named.url,
            format!(
                "https://yoke.is/join/site-co/viewer/{}#k={key}&i=abc",
                "0".repeat(32)
            )
        );
        assert_eq!((named.id.as_str(), named.joined), ("abc", Some(2)));
        assert_eq!(view.clone().named("").url, view.url);
        // The guest's app also accepts a card hint appended to the link.
        let invite = crate::guest::parse_link(&format!("{}&b=t-1", named.url), "").unwrap();
        assert_eq!((invite.key, invite.secret.as_str()), (Some(key), "abc"));
        assert_eq!(invite.name, "site co");
    }

    #[test]
    fn a_named_single_use_invite_keeps_its_staging_relay_and_keyless_fragment() {
        let room_id = "0".repeat(32);
        let room = new_room("p", crate::relay::STAGING_RELAY, &room_id, "org", 0);
        let token = crate::keywrap::new_token();
        let plain = invite_link(&room, "abc", &token);
        let named = invite_link_named(
            invite_link_role(plain.clone(), RoomRole::Collaborator),
            "Café / Arcanist",
        );
        assert_eq!(
            named,
            format!(
                "https://yoke.is/join/caf%C3%A9-arcanist/editor/{room_id}#{}",
                plain.split_once('#').unwrap().1
            )
        );
        let invite = crate::guest::parse_link(&named, "").unwrap();
        assert_eq!(invite.room, room_id);
        assert_eq!(invite.relay, crate::relay::STAGING_RELAY);
        assert_eq!(invite.token.as_deref(), Some(token.as_str()));
        assert_eq!(invite.secret, "abc");
        assert_eq!(invite.name, "café arcanist");
        assert!(invite.key.is_none());
    }

    #[test]
    fn a_team_lead_invite_path_opens_in_the_guests_app() {
        let room_id = "0".repeat(32);
        let room = new_room("p", crate::relay::STAGING_RELAY, &room_id, "org", 0);
        let plain = invite_link(&room, "abc", &crate::keywrap::new_token());
        let lead = format!(
            "https://yoke.is/join/site-co/lead/{room_id}#{}",
            plain.split_once('#').unwrap().1
        );
        let invite = crate::guest::parse_link(&lead, "").unwrap();
        assert_eq!(
            (invite.room.as_str(), invite.name.as_str()),
            (room_id.as_str(), "site co")
        );
    }

    #[test]
    fn a_team_lead_link_sent_with_a_space_in_its_role_still_opens() {
        let key = RoomKey::random().encode();
        let old = format!(
            "https://yoke.is/join/{}#k={key}&i=abc&r=team lead&n=Site",
            "0".repeat(32)
        );
        let invite = crate::guest::parse_link(&old, "").unwrap();
        assert_eq!(
            (invite.key, invite.secret.as_str(), invite.name.as_str()),
            (Some(key), "abc", "Site")
        );
    }

    #[test]
    fn a_team_lead_invite_can_be_asked_for() {
        assert_eq!(crate::invite_role(Some("lead")).ok(), Some(RoomRole::Lead));
        assert_eq!(
            crate::invite_role(Some("collaborator")).ok(),
            Some(RoomRole::Collaborator)
        );
    }

    fn relay_frame(json: &str) -> Frame {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn a_guest_who_leaves_while_waiting_is_no_longer_waiting_and_can_come_back() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        let none = FakeMembers(vec![]);
        let joined = r#"{"v":1,"seq":1,"from":"relay","type":"member","body":"","member":"m8","name":"Ada"}"#;
        h.on_frame(relay_frame(joined), &sous, &none);
        let out = h.on_frame(
            send(&h, 2, "m8", "c1", serde_json::json!({"text": "hi"})),
            &sous,
            &none,
        );
        assert_eq!(acks(&h, &out), vec![Ack::Waiting]);
        h.on_frame(
            relay_frame(
                r#"{"v":1,"seq":3,"from":"relay","type":"member","body":"","member":"m8","left":true}"#,
            ),
            &sous,
            &none,
        );
        assert!(h.room.members.is_empty() && h.room.held.is_empty());
        let saved = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert!(saved.room.members.is_empty() && saved.room.held.is_empty());
        assert!(sous.sent.borrow().is_empty());
        // Not removed by the host: a new invite brings them back to wait again.
        h.on_frame(
            relay_frame(&joined.replace("\"seq\":1", "\"seq\":4")),
            &sous,
            &none,
        );
        assert!(matches!(&h.room.members[..], [m] if m.id == "m8" && !m.admitted));
    }

    #[test]
    fn a_leave_from_someone_let_in_whom_the_relay_still_lists_changes_nothing() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let left =
            r#"{"v":1,"seq":1,"from":"relay","type":"member","body":"","member":"m1","left":true}"#;
        h.on_frame(relay_frame(left), &sous, &sam());
        assert!(matches!(&h.room.members[..], [m] if m.id == "m1" && m.admitted));
        // Nor when the list can't be read.
        let left = left.replace("\"seq\":1", "\"seq\":2");
        h.on_frame(relay_frame(&left), &sous, &FakeMembers(vec![]));
        assert!(matches!(&h.room.members[..], [m] if m.id == "m1" && m.admitted));
    }

    #[test]
    fn someone_let_in_who_left_and_came_back_waiting_is_gone_here_too() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        // They left, then redeemed a single-use invite before this Mac heard: listed, waiting.
        let waiting = FakeMembers(vec![Member {
            id: "m1".into(),
            name: "Sam".into(),
            admitted: false,
            ..Default::default()
        }]);
        let left =
            r#"{"v":1,"seq":1,"from":"relay","type":"member","body":"","member":"m1","left":true}"#;
        h.on_frame(relay_frame(left), &sous, &waiting);
        assert!(h.member("m1").is_none());
        // The saved read still shows whom the relay lists.
        let read = std::fs::read_to_string(members_path(d.path(), "P")).unwrap();
        let read: serde_json::Value = serde_json::from_str(&read).unwrap();
        assert_eq!(read["relay"][0]["id"], "m1");
    }

    /// The relay's list with `m1` back through a single-use invite, waiting for Admit.
    fn m1_waiting() -> FakeMembers {
        FakeMembers(vec![Member {
            id: "m1".into(),
            name: "Sam".into(),
            admitted: false,
            ..Default::default()
        }])
    }

    #[test]
    fn someone_whose_leave_this_mac_missed_waits_once_a_list_says_so() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        // The leave frame aged out while the Mac was off; the list read on reconnect is all
        // there is.
        let before = h.changes();
        h.merge_read(m1_waiting().0, before);
        assert!(matches!(&h.room.members[..], [m] if m.id == "m1" && !m.admitted));
        let out = h.on_frame(
            send(&h, 1, "m1", "c1", serde_json::json!({"text": "hi"})),
            &sous,
            &m1_waiting(),
        );
        assert_eq!(acks(&h, &out), vec![Ack::Waiting]);
        assert!(sous.sent.borrow().is_empty());
    }

    #[test]
    fn a_list_read_before_the_hosts_admit_doesnt_take_it_back() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        h.refresh(&m1_waiting()).unwrap();
        let before = h.changes();
        h.admit("m1", &sous, &sam()).1.unwrap();
        h.merge_read(m1_waiting().0, before);
        assert!(matches!(&h.room.members[..], [m] if m.id == "m1" && m.admitted));
    }

    #[test]
    fn the_list_read_to_check_a_leave_also_applies_the_roles_it_gives() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let member = |id: &str, role| Member {
            id: id.into(),
            name: id.into(),
            admitted: true,
            role,
            ..Default::default()
        };
        let list =
            |roles: [(&str, RoomRole); 2]| FakeMembers(roles.map(|(id, r)| member(id, r)).into());
        let (owner, collaborator) = (RoomRole::Owner, RoomRole::Collaborator);
        let mut room = new_room("P", "https://relay.invalid", "r1", "org", 0);
        let both = list([("ana", owner), ("ben", owner)]);
        room.members = both.0.clone();
        let mut h = HostRoom::new(d.path(), room).unwrap();
        h.refresh(&both).unwrap();
        let is = |who: &str| is_admitted_owner(d.path(), "P", who);
        assert!(is("ana") && is("ben"));
        let left = |seq: u64, id: &str| {
            relay_frame(&format!(
                r#"{{"v":1,"seq":{seq},"from":"relay","type":"member","body":"","member":"{id}","left":true}}"#
            ))
        };
        // Still in, but a Collaborator now.
        let now = list([("ana", collaborator), ("ben", owner)]);
        h.on_frame(left(1, "ana"), &sous, &now);
        assert!(matches!(h.member("ana"), Some(m) if m.admitted && m.role == collaborator));
        assert!(!is("ana") && is("ben"));
        // Ana is out, and the same list has Ben as a Collaborator.
        let now = FakeMembers(vec![member("ben", collaborator)]);
        h.on_frame(left(2, "ana"), &sous, &now);
        assert!(h.member("ana").is_none());
        assert!(matches!(h.member("ben"), Some(m) if m.admitted && m.role == collaborator));
        assert!(!is("ben"));
    }

    #[test]
    fn a_leave_that_couldnt_be_checked_holds_their_messages_until_a_list_is_read() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let down = FakeMembers(vec![]);
        let left =
            r#"{"v":1,"seq":1,"from":"relay","type":"member","body":"","member":"m1","left":true}"#;
        h.on_frame(relay_frame(left), &sous, &down);
        // Still unread: their message waits for the host rather than going to an agent.
        let out = h.on_frame(
            send(&h, 2, "m1", "c1", serde_json::json!({"text": "hi"})),
            &sous,
            &down,
        );
        assert_eq!(acks(&h, &out), vec![Ack::Held { error: None }]);
        // Read now: back through a single-use invite, so they wait for Admit.
        let out = h.on_frame(
            send(&h, 3, "m1", "c2", serde_json::json!({"text": "hi"})),
            &sous,
            &m1_waiting(),
        );
        assert_eq!(acks(&h, &out), vec![Ack::Waiting]);
        assert!(matches!(&h.room.members[..], [m] if m.id == "m1" && !m.admitted));
        assert!(sous.sent.borrow().is_empty());
    }

    #[test]
    fn a_leave_that_couldnt_be_checked_changes_nothing_once_a_list_says_theyre_in() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let left =
            r#"{"v":1,"seq":1,"from":"relay","type":"member","body":"","member":"m1","left":true}"#;
        h.on_frame(relay_frame(left), &sous, &FakeMembers(vec![]));
        let out = h.on_frame(
            send(&h, 2, "m1", "c1", serde_json::json!({"text": "hi"})),
            &sous,
            &FakeMembers(vec![]),
        );
        assert_eq!(acks(&h, &out), vec![Ack::Held { error: None }]);
        let out = h.on_frame(
            send(&h, 3, "m1", "c2", serde_json::json!({"text": "hi"})),
            &sous,
            &sam(),
        );
        assert!(!matches!(
            acks(&h, &out)[..],
            [Ack::Waiting | Ack::Held { error: None }]
        ));
        assert!(matches!(&h.room.members[..], [m] if m.id == "m1" && m.admitted));
        // What waited meanwhile is the host's to approve.
        h.approve("m1", "c1", &sous).1.unwrap();
        assert!(h.room.held.is_empty());
    }

    #[test]
    fn someone_let_in_who_leaves_the_project_is_gone_here_as_on_the_server() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        let name = h.name_of("m1");
        let body = serde_json::json!({"text": "hi", "cook": "rev"});
        let out = h.on_frame(send(&h, 1, "m1", "c1", body), &sous, &sam());
        assert_eq!(acks(&h, &out), [Ack::Held { error: None }]);
        // The project server takes them out and lists only who is still in.
        let ada = FakeMembers(vec![Member {
            id: "m2".into(),
            name: "Ada".into(),
            ..Default::default()
        }]);
        let left =
            r#"{"v":1,"seq":2,"from":"relay","type":"member","body":"","member":"m1","left":true}"#;
        h.on_frame(relay_frame(left), &sous, &ada);
        assert!(h.member("m1").is_none() && h.room.held.is_empty());
        let saved = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert!(saved.room.members.is_empty() && saved.room.held.is_empty());
        let log = crate::audit::read(d.path(), "P").unwrap();
        let leave = log.entries.last().unwrap();
        assert_eq!(leave.action, format!("Withdrawn: {name} left the project"));
        assert_eq!(leave.actor.name, name);
        // Left, not removed: a new invite brings them back to wait for Admit.
        assert!(h.room.revoked.is_empty());
        let joined = r#"{"v":1,"seq":3,"from":"relay","type":"member","body":"","member":"m1","name":"Sam","invite":"inv-9"}"#;
        h.room.invites.push("inv-9".into());
        h.on_frame(relay_frame(joined), &sous, &ada);
        assert!(matches!(&h.room.members[..], [m] if m.id == "m1" && !m.admitted));
    }

    #[test]
    fn someone_who_joins_by_email_address_is_let_in_as_the_server_lets_them_in() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        assert!(h.room.links.is_empty());
        // The address invite was made on the server: this Mac never held it.
        h.on_frame(
            joined(1, "m8", "a1b2c3d4e5f60718", "address"),
            &sous,
            &sam(),
        );
        assert!(matches!(h.member("m8"), Some(m) if m.admitted && m.role == RoomRole::Viewer));
        assert!(!h.room.key_asks.contains_key("m8"));
        let saved = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert!(saved.member("m8").is_some_and(|m| m.admitted));
    }

    #[test]
    fn someone_at_a_sharing_domain_is_let_in_and_shown_as_left_once_the_relay_takes_them_out() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        h.on_frame(joined(1, "m8", "domain:ibm.com", "domain"), &sous, &sam());
        assert!(matches!(h.member("m8"), Some(m) if m.admitted && m.role == RoomRole::Viewer));
        // Their verified ibm.com address lapsed: the relay took them out and says why.
        let left = r#"{"v":1,"seq":2,"from":"relay","type":"member","body":"","member":"m8","left":true,"left_domain":"ibm.com"}"#;
        h.on_frame(relay_frame(left), &sous, &sam());
        assert!(h.member("m8").is_none());
        assert_eq!(
            h.room.left_domain,
            vec![LeftDomain {
                id: "m8".into(),
                name: "Ada".into(),
                photo: None,
                domain: "ibm.com".into()
            }]
        );
        // Not a removal by the host: nothing keeps them out, and the mark is kept with the room.
        assert!(h.room.revoked.is_empty());
        let saved = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert_eq!(saved.room.left_domain.len(), 1);
        // Back through the domain: the mark goes.
        h.on_frame(joined(3, "m8", "domain:ibm.com", "domain"), &sous, &sam());
        assert!(h.room.left_domain.is_empty());
        assert!(h.member("m8").is_some_and(|m| m.admitted));
    }

    #[test]
    fn someone_waiting_here_whose_domain_lapsed_while_the_host_was_away_is_shown_as_left_with_it() {
        let sous = FakeSous::default();
        let leave = |h: &mut HostRoom, seq: u64, id: &str, why: &str| {
            let frame = format!(
                r#"{{"v":1,"seq":{seq},"from":"relay","type":"member","body":"","member":"{id}","left":true{why}}}"#
            );
            h.on_frame(relay_frame(&frame), &sous, &sam());
        };
        let lapsed = r#","left_domain":"ibm.com""#;
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        for (id, name) in [("m8", "Ada"), ("m9", "Bo")] {
            h.joined(id, name, None, RoomRole::Viewer);
        }
        // Back online, the app reads the relay's list first: neither is on it any more.
        h.merge(Vec::new());
        assert!(h.room.members.is_empty() && h.room.left_domain.is_empty());
        // The frames kept meanwhile come next, and only Ada's names a domain.
        leave(&mut h, 1, "m8", lapsed);
        leave(&mut h, 2, "m9", "");
        let ada = LeftDomain {
            id: "m8".into(),
            name: "Ada".into(),
            photo: None,
            domain: "ibm.com".into(),
        };
        assert_eq!(h.room.left_domain, std::slice::from_ref(&ada));
        let saved = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert_eq!(saved.room.left_domain, [ada]);
        assert!(h.room.members.is_empty() && h.room.revoked.is_empty());
        // Bo's leave is settled: a later frame about them has no one to name.
        leave(&mut h, 3, "m9", lapsed);
        assert_eq!(h.room.left_domain.len(), 1);
    }

    #[test]
    fn a_plain_leave_takes_out_an_admitted_domain_member_and_marks_no_domain() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        h.on_frame(joined(1, "m8", "domain:ibm.com", "domain"), &sous, &sam());
        let left =
            r#"{"v":1,"seq":2,"from":"relay","type":"member","body":"","member":"m8","left":true}"#;
        // What the relay sends for each person a domain's removal takes out.
        h.on_frame(relay_frame(left), &sous, &sam());
        assert!(h.member("m8").is_none());
        assert!(h.room.left_domain.is_empty());
        let saved = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert!(saved.member("m8").is_none());
    }

    /// The relay's `member` frame for Ada, let in at Viewer through `invite`, `by` one route.
    fn joined(seq: u64, member: &str, invite: &str, by: &str) -> Frame {
        relay_frame(&format!(
            r#"{{"v":1,"seq":{seq},"from":"relay","type":"member","body":"","member":"{member}","name":"Ada","role":"viewer","invite":"{invite}","admitted":true,"by":"{by}"}}"#
        ))
    }

    #[test]
    fn an_invite_this_mac_never_made_lets_in_only_by_email_address() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        // A link revoked here while it was being redeemed, or one made on another Mac: not an
        // email invite, so the relay's word alone doesn't let them in.
        h.on_frame(
            joined(1, "m8", "a1b2c3d4e5f60718", "reusable"),
            &sous,
            &sam(),
        );
        assert!(matches!(h.member("m8"), Some(m) if !m.admitted));
        h.on_frame(joined(2, "m9", "b1b2c3d4e5f60718", "link"), &sous, &sam());
        assert!(matches!(h.member("m9"), Some(m) if !m.admitted));
        // An older relay doesn't say how: they wait too, as does a frame that names no invite.
        let old = r#"{"v":1,"seq":3,"from":"relay","type":"member","body":"","member":"m7","name":"Cy","role":"viewer","invite":"c1b2c3d4e5f60718","admitted":true}"#;
        h.on_frame(relay_frame(old), &sous, &sam());
        assert!(matches!(h.member("m7"), Some(m) if !m.admitted));
        let unnamed = r#"{"v":1,"seq":4,"from":"relay","type":"member","body":"","member":"m6","name":"Di","admitted":true}"#;
        h.on_frame(relay_frame(unnamed), &sous, &sam());
        assert!(matches!(h.member("m6"), Some(m) if !m.admitted));
    }

    #[test]
    fn a_reusable_link_the_host_holds_lets_in_and_a_single_use_invite_waits() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        h.room.links.push(SecretLink {
            id: "l1".into(),
            role: RoomRole::Viewer,
            secret: "s".into(),
            created: 0,
            expires: None,
            lasts: None,
            by: None,
            by_role: None,
        });
        h.on_frame(joined(1, "m8", "l1", "reusable"), &sous, &sam());
        assert!(matches!(h.member("m8"), Some(m) if m.admitted));
        // A single-use invite of this Mac's, for someone new: the relay holds them for Admit.
        h.room.invites.push("inv-1".into());
        let waiting = r#"{"v":1,"seq":2,"from":"relay","type":"member","body":"","member":"m9","name":"Bo","role":"viewer","invite":"inv-1","by":"link"}"#;
        h.on_frame(relay_frame(waiting), &sous, &sam());
        assert!(matches!(h.member("m9"), Some(m) if !m.admitted));
        // Through a link of the host's that has run out, they wait for Admit.
        h.room.links[0].expires = Some(1);
        h.on_frame(joined(3, "m7", "l1", "reusable"), &sous, &sam());
        assert!(matches!(h.member("m7"), Some(m) if !m.admitted));
    }

    #[test]
    fn a_live_link_lets_in_only_someone_who_came_through_it() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        h.room.links.push(SecretLink {
            id: "l1".into(),
            role: RoomRole::Viewer,
            secret: "s".into(),
            created: 0,
            expires: None,
            lasts: None,
            by: None,
            by_role: None,
        });
        h.room.invites.push("inv-1".into());
        // In on the relay through a link revoked mid-join, then a single-use Viewer invite.
        h.on_frame(joined(1, "m8", "inv-1", "link"), &sous, &sam());
        // Through an older Viewer link, revoked as `l1` replaced it.
        h.on_frame(joined(2, "m9", "l0", "reusable"), &sous, &sam());
        assert!(matches!(h.member("m8"), Some(m) if !m.admitted));
        assert!(matches!(h.member("m9"), Some(m) if !m.admitted));
    }

    #[test]
    fn a_waiting_guest_the_relay_no_longer_lists_is_no_longer_waiting() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let none = FakeMembers(vec![]);
        let joined = r#"{"v":1,"seq":1,"from":"relay","type":"member","body":"","member":"m8","name":"Ada"}"#;
        h.on_frame(relay_frame(joined), &sous, &none);
        h.on_frame(
            send(&h, 2, "m8", "c1", serde_json::json!({"text": "hi"})),
            &sous,
            &none,
        );
        // Someone the relay doesn't list yet: what they sent waits for them.
        h.on_frame(
            send(&h, 3, "m3", "c2", serde_json::json!({"text": "early"})),
            &sous,
            &none,
        );
        h.room.asking.push(Held {
            member: "m8".into(),
            ..h.room.held[0].clone()
        });
        h.room.key_asks.insert(
            "m8".into(),
            KeyAsk {
                pk: "pk".into(),
                token: "t".into(),
            },
        );
        assert_eq!((h.room.members.len(), h.room.held.len()), (2, 2));
        // Ada left while the host was away, longer than the relay keeps the frame that said so.
        h.merge(sam().list().unwrap());
        let ids = |h: &HostRoom| {
            h.room
                .members
                .iter()
                .map(|m| m.id.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(&h), ["m1"]);
        let held: Vec<_> = h.room.held.iter().map(|x| x.member.as_str()).collect();
        assert_eq!(held, ["m3"]);
        assert!(h.room.asking.is_empty() && h.room.key_asks.is_empty());
        assert_eq!(
            ids(&HostRoom::load(d.path(), "P").unwrap().unwrap()),
            ["m1"]
        );
        // Someone admitted stays until the host removes them, listed or not.
        h.merge(vec![Member {
            id: "m2".into(),
            name: "Rae".into(),
            ..Default::default()
        }]);
        assert_eq!(ids(&h), ["m1", "m2"]);
        assert!(h.room.members[0].admitted);
    }

    #[test]
    fn a_members_role_comes_from_the_relay_and_an_unknown_one_reads_as_viewer() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        let frame: Frame = serde_json::from_str(
            r#"{"v":1,"seq":1,"from":"relay","type":"member","body":"","member":"m8","name":"Ada","role":"viewer"}"#,
        )
        .unwrap();
        h.on_frame(frame, &sous, &FakeMembers(vec![]));
        assert_eq!(h.room.members[0].role, RoomRole::Viewer);
        // A later invite made them an owner; the relay's list says so.
        let listed: Vec<Member> = serde_json::from_str(
            r#"[{"id":"m8","name":"Ada","role":"owner"},{"id":"m9","name":"Bo"},{"id":"m10","name":"Cy","role":"admin"}]"#,
        )
        .unwrap();
        h.merge(listed);
        let roles: Vec<_> = h.room.members.iter().map(|m| m.role).collect();
        assert_eq!(
            roles,
            [RoomRole::Owner, RoomRole::Collaborator, RoomRole::Viewer]
        );
        // A room saved before roles reads as Collaborator.
        let old: Member =
            serde_json::from_str(r#"{"id":"m1","name":"Sam","admitted":true}"#).unwrap();
        assert_eq!(old.role, RoomRole::Collaborator);
    }

    #[test]
    fn a_members_photo_follows_what_the_relay_last_said_and_is_kept_with_the_room() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let told = |h: &mut HostRoom, seq: u64, photo: &str| {
            let frame: Frame = serde_json::from_str(&format!(
                r#"{{"v":1,"seq":{seq},"from":"relay","type":"member","body":"","member":"m1","name":"SAM","role":"collaborator"{photo}}}"#
            ))
            .unwrap();
            h.on_frame(frame, &sous, &FakeMembers(vec![]));
            let m = h.room.members[0].clone();
            assert_eq!((m.name.as_str(), m.admitted), ("SAM", true));
            m.photo
        };
        let ada = Some("https://img.clerk.com/a".to_string());
        let seq = h.room.last_seq;
        assert_eq!(
            told(&mut h, seq + 1, r#","photo":"https://img.clerk.com/a""#),
            ada
        );
        let saved = std::fs::read_to_string(path(d.path(), "P")).unwrap();
        assert!(saved.contains("https://img.clerk.com/a"));
        assert_eq!(told(&mut h, seq + 2, ""), None, "a removed photo is gone");
        // The relay's list, read after each connect, says the same.
        let listed = |photo: &str| -> Vec<Member> {
            serde_json::from_str(&format!(
                r#"[{{"id":"m1","name":"Sam","email":"s@example.com","photo":{photo}}}]"#
            ))
            .unwrap()
        };
        h.merge(listed(r#""https://img.clerk.com/a""#));
        assert_eq!(h.room.members[0].photo, ada);
        h.merge(listed("null"));
        assert_eq!(h.room.members[0].photo, None);
        // A room or a host's answer from before photos reads as having none.
        let old: Member = serde_json::from_str(r#"{"id":"m1","name":"Sam"}"#).unwrap();
        assert_eq!(old.photo, None);
        assert!(!serde_json::to_string(&old).unwrap().contains("photo"));
    }

    /// A host's room in `dir`, hosted by "Pat", where Sam (m1) is Accountable for demo-1 and the
    /// host for demo-2.
    fn with_picks(dir: &Path) -> HostRoom {
        let store = crate::store::Store::new(dir.to_path_buf());
        let config = crate::store::Config {
            user_name: "Pat".into(),
            ..Default::default()
        };
        store.save_config(&config).unwrap();
        let h = admitted(dir, &FakeSous::default());
        // Kept by name, as picks from before member ids are.
        let people: Vec<_> = (crate::accountable::people("Pat", &h.room.members).iter())
            .map(|p| Entry::from(p.as_str()))
            .collect();
        for (bead, name) in [("demo-1", "Sam"), ("demo-2", "Pat")] {
            let set = crate::accountable::set;
            set(
                dir,
                "P",
                bead,
                name,
                None,
                "Pat",
                &people,
                Default::default(),
            )
            .unwrap();
        }
        h
    }

    /// The relay lists `id` as `name` at `role` now; who is Accountable for demo-1 and demo-2
    /// after it, and how many changes the log holds.
    fn called(h: &mut HostRoom, id: &str, name: &str, role: RoomRole) -> (String, String, usize) {
        let mut m = h.member(id).unwrap().clone();
        (m.name, m.role) = (name.into(), role);
        h.merge(vec![m]);
        let picks = crate::accountable::list(&h.store_dir, "P").unwrap();
        let log = std::fs::read_to_string(h.store_dir.join(crate::accountable::LOG)).unwrap();
        let of = |bead: &str| picks[bead].name().to_string();
        (of("demo-1"), of("demo-2"), log.lines().count())
    }

    fn picks(one: &str, two: &str, changes: usize) -> (String, String, usize) {
        (one.into(), two.into(), changes)
    }

    const COLLABORATOR: RoomRole = RoomRole::Collaborator;

    #[test]
    fn an_admitted_members_earlier_names_are_kept_once_each_for_records_that_name_them() {
        let d = tempfile::tempdir().unwrap();
        let mut h = with_picks(d.path());
        called(&mut h, "m1", "Samantha", COLLABORATOR);
        called(&mut h, "m1", "SAMANTHA", COLLABORATOR);
        called(&mut h, "m1", "Sam", COLLABORATOR);
        called(&mut h, "m1", "Samantha", COLLABORATOR);
        let earlier = |h: &HostRoom| h.room.member_names.get("m1").cloned().unwrap_or_default();
        assert_eq!(earlier(&h), ["Sam", "SAMANTHA"]);
    }

    #[test]
    fn a_member_who_changes_their_name_stays_accountable_for_what_they_were_picked_for() {
        let d = tempfile::tempdir().unwrap();
        let mut h = with_picks(d.path());
        assert_eq!(
            called(&mut h, "m1", "Samantha", COLLABORATOR),
            picks("Samantha", "Pat", 3)
        );
        // The task's log says it is the same person, not that another took over.
        let log: Vec<_> = crate::accountable::history(d.path(), "P", "demo-1")
            .unwrap()
            .into_iter()
            .map(|c| (c.by, c.before, c.after, c.renamed))
            .collect();
        let name = |n: &str| Some(n.to_string());
        assert_eq!(
            log,
            [
                ("Pat".into(), None, name("Sam"), false),
                ("Samantha".into(), name("Sam"), name("Samantha"), true),
            ]
        );
        // New capitals are the same name.
        assert_eq!(
            called(&mut h, "m1", "SAMANTHA", COLLABORATOR),
            picks("Samantha", "Pat", 3)
        );
        // A new name and more power at once: they wait for Admit again, and keep what was theirs.
        assert_eq!(
            called(&mut h, "m1", "Sam", RoomRole::Owner),
            picks("Sam", "Pat", 4)
        );
        assert!(!h.room.members[0].admitted);
        // Made a Viewer they can't be Accountable for now, and it waits for them.
        assert_eq!(
            called(&mut h, "m1", "Sammy", RoomRole::Viewer),
            picks("Sammy", "Pat", 5)
        );
    }

    #[test]
    fn a_new_name_never_moves_what_someone_is_accountable_for_to_or_from_anyone_else() {
        let d = tempfile::tempdir().unwrap();
        let mut h = with_picks(d.path());
        h.room.members.push(Member {
            id: "m2".into(),
            name: "Ann".into(),
            admitted: true,
            ..Default::default()
        });
        let unmoved = picks("Sam", "Pat", 2);
        // Under the host's name, or another member's, theirs couldn't be told from those; back
        // under their own it is theirs again.
        for taken in ["pat", "Ann"] {
            assert_eq!(called(&mut h, "m1", taken, COLLABORATOR), unmoved);
            assert_eq!(called(&mut h, "m1", "Sam", COLLABORATOR), unmoved);
        }
        // Nor do they take what is another's by sharing their name for a while.
        assert_eq!(called(&mut h, "m2", "SAM", COLLABORATOR), unmoved);
        assert_eq!(called(&mut h, "m2", "Ann", COLLABORATOR), unmoved);
    }

    #[test]
    fn a_pick_kept_by_id_follows_its_member_through_a_name_another_has() {
        let d = tempfile::tempdir().unwrap();
        let mut h = with_picks(d.path());
        h.room.members.push(Member {
            id: "m2".into(),
            name: "Ann".into(),
            admitted: true,
            ..Default::default()
        });
        let choices = crate::accountable::choices("Pat", &h.room.members);
        let set = crate::accountable::set;
        set(
            d.path(),
            "P",
            "demo-1",
            "Sam",
            Some("m1"),
            "Pat",
            &choices,
            Default::default(),
        )
        .unwrap();
        let pick =
            |h: &HostRoom| crate::accountable::list(&h.store_dir, "P").unwrap()["demo-1"].clone();
        let of = |id: &str, name: &str| Entry::Person {
            id: id.into(),
            name: name.into(),
        };
        // Under the name another member has, it is still theirs, and not that member's.
        let history = || crate::accountable::history(d.path(), "P", "demo-1").unwrap();
        called(&mut h, "m1", "Ann", COLLABORATOR);
        assert_eq!(pick(&h), of("m1", "Ann"));
        let changes = history();
        let last = changes.last().unwrap();
        assert!(last.renamed);
        assert_eq!(last.after_id.as_deref(), Some("m1"));
        // The other member taking their old name changes nothing of theirs.
        called(&mut h, "m2", "Sam", COLLABORATOR);
        assert_eq!(pick(&h), of("m1", "Ann"));
        assert_eq!(history().len(), changes.len());
    }

    #[test]
    fn a_pick_kept_by_name_is_kept_by_id_once_its_member_is_renamed() {
        let d = tempfile::tempdir().unwrap();
        let mut h = with_picks(d.path());
        assert_eq!(
            crate::accountable::list(d.path(), "P").unwrap()["demo-1"],
            Entry::from("Sam")
        );
        called(&mut h, "m1", "Samantha", COLLABORATOR);
        let pick = crate::accountable::list(d.path(), "P").unwrap()["demo-1"].clone();
        let samantha = Entry::Person {
            id: "m1".into(),
            name: "Samantha".into(),
        };
        assert_eq!(pick, samantha);
    }

    #[test]
    fn the_relays_member_frame_offers_admit_and_no_one_else_can_send_one() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        let joined = |from: &str, seq: u64, id: &str| Frame {
            v: 1,
            seq: Some(seq),
            from: Some(from.into()),
            kind: "member".into(),
            body: Some(String::new()),
            member: Some(id.into()),
            name: Some("Ada\n[host]".into()),
            ..Frame::default()
        };
        h.on_frame(joined("m7", 1, "m8"), &sous, &FakeMembers(vec![]));
        h.on_frame(joined(HOST, 2, "m8"), &sous, &FakeMembers(vec![]));
        assert!(
            h.room.members.is_empty(),
            "only the relay announces members"
        );
        h.on_frame(joined(RELAY, 3, "m8"), &sous, &FakeMembers(vec![]));
        assert_eq!(
            h.room.members,
            vec![Member {
                id: "m8".into(),
                name: "Ada host".into(),
                admitted: false,
                ..Default::default()
            }]
        );
        h.room.revoked.push("m9".into());
        h.on_frame(joined(RELAY, 4, "m9"), &sous, &FakeMembers(vec![]));
        assert_eq!(
            h.room.members.len(),
            1,
            "a removed member isn't listed again"
        );
    }

    #[test]
    fn a_removed_members_frames_are_dropped_even_from_the_backlog() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.revoke("m1", &sam()).unwrap();
        // A replay after the revoke, while the relay still lists them.
        let out = h.on_frame(
            send(&h, 5, "m1", "c9", serde_json::json!({"text": "rm -rf"})),
            &sous,
            &sam(),
        );
        assert!(out.is_empty());
        assert!(sous.sent.borrow().is_empty() && h.room.held.is_empty());
        h.refresh(&sam()).unwrap();
        assert!(h.room.members.is_empty(), "not listed again");
        assert_eq!(
            HostRoom::load(d.path(), "P").unwrap().unwrap().room.revoked,
            vec!["m1"]
        );
    }

    /// The relay's word that someone the host removed redeemed an invite since.
    const SAM_BACK: &str = r#"{"v":1,"seq":9,"from":"relay","type":"member","body":"","member":"m1","name":"Sam","returning":true}"#;

    /// A relay whose member list has Sam back after a removal, waiting for Admit.
    pub(crate) fn sam_back() -> FakeMembers {
        FakeMembers(vec![Member {
            id: "m1".into(),
            name: "Sam".into(),
            returning: true,
            asked_again: false,
            addressed: None,
            joined: None,
            ..Default::default()
        }])
    }

    /// A relay that answers each Remove saying whether it recorded it (`records`); an older relay
    /// never said so. Lists `list` as its members.
    struct Recording {
        records: bool,
        list: Vec<Member>,
        asked: RefCell<Vec<String>>,
    }

    impl Recording {
        fn new(records: bool, list: Vec<Member>) -> Recording {
            let asked = RefCell::default();
            Recording {
                records,
                list,
                asked,
            }
        }
    }

    impl Members for Recording {
        fn list(&self) -> Result<Vec<Member>, String> {
            Ok(self.list.clone())
        }
        fn admit(&self, _: &str) -> Result<(), String> {
            Ok(())
        }
        fn revoke(&self, id: &str) -> Result<bool, String> {
            self.asked.borrow_mut().push(id.into());
            Ok(self.records)
        }
        fn drop_invite(&self, _: &str) -> Result<bool, String> {
            Ok(false)
        }
        fn invite(&self, _: RoomRole) -> Result<(String, String), String> {
            Err("not asked".into())
        }
    }

    #[test]
    fn someone_back_after_a_removal_the_relay_never_recorded_waits_for_admit_and_isnt_removed_again(
    ) {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let owner = Member {
            id: "owner".into(),
            name: "Mary".into(),
            admitted: true,
            role: RoomRole::Owner,
            ..Default::default()
        };
        // The host removed two people through an older relay, which records no removal. The Owner
        // came back through a link, so that relay lists them with no `returning` mark.
        let mut h = host_room(d.path());
        h.room.members.push(owner.clone());
        let old = Recording::new(false, Vec::new());
        h.revoke("owner", &old).unwrap();
        h.revoke("gone", &old).unwrap();
        // The host's app updates and connects to a relay that does record removals.
        let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
        let new = Recording::new(true, vec![owner.clone()]);
        // A list read before a removal made since says nothing about who is back.
        h.merge_read(vec![owner.clone()], h.changes() + 1);
        assert!(h.room.members.is_empty());
        // The read on connecting, then the first refresh.
        h.merge_read(vec![owner], h.changes());
        h.refresh(&new).unwrap();
        assert_eq!(*new.asked.borrow(), ["gone"], "only who is still out");
        assert!(
            matches!(&h.room.members[..], [m] if m.id == "owner" && !m.admitted),
            "they wait for the host's Admit"
        );
        h.admit("owner", &sous, &new).1.unwrap();
        let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
        h.refresh(&new).unwrap();
        assert!(h.member("owner").is_some_and(|m| m.admitted));
        assert_eq!(*new.asked.borrow(), ["gone"]);
    }

    #[test]
    fn the_hosts_admit_ends_a_removal_here_too() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        h.room.members.push(Member {
            id: "back".into(),
            name: "Mary".into(),
            role: RoomRole::Owner,
            ..Default::default()
        });
        h.room.revoked = vec!["back".into()];
        h.room.recorded = vec!["back".into()];
        let relay = Recording::new(true, Vec::new());
        h.admit("back", &FakeSous::default(), &relay).1.unwrap();
        assert!(h.room.revoked.is_empty() && h.room.recorded.is_empty());
    }

    #[test]
    fn removals_an_older_relay_may_have_lost_go_again_until_a_relay_records_them() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        // Removed through a relay that never said whether it recorded the removal; m3 has come
        // back through an invite since, so only the host's Admit decides about them.
        h.room.revoked = vec!["m1".into(), "m2".into(), "m3".into()];
        let m3_back = Member {
            id: "m3".into(),
            returning: true,
            ..Default::default()
        };
        let old = Recording::new(false, vec![m3_back]);
        h.refresh(&old).unwrap();
        h.refresh(&old).unwrap();
        assert_eq!(*old.asked.borrow(), ["m1", "m2", "m1", "m2"], "asked again");
        // While everything is stopped, nothing goes.
        let stopped = d.path().join(crate::stop::FILE);
        std::fs::write(&stopped, "{}").unwrap();
        // m3 still waits on the new relay: a list without them would mean they left.
        let m3_waiting = Member {
            id: "m3".into(),
            ..Default::default()
        };
        let new = Recording::new(true, vec![m3_waiting]);
        h.refresh(&new).unwrap();
        assert!(new.asked.borrow().is_empty());
        std::fs::remove_file(&stopped).unwrap();
        h.refresh(&new).unwrap();
        let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
        h.refresh(&new).unwrap();
        assert_eq!(
            *new.asked.borrow(),
            ["m1", "m2"],
            "once recorded, never again"
        );
        // A Remove the relay records the first time needs no second try.
        h.revoke("m4", &new).unwrap();
        h.refresh(&new).unwrap();
        assert_eq!(*new.asked.borrow(), ["m1", "m2", "m4"]);
        // Each one sent again is logged beside the rooms, with what the relay answered.
        let log = std::fs::read_to_string(d.path().join("room-removals.jsonl")).unwrap();
        let lines: Vec<serde_json::Value> = log
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        let said: Vec<_> = lines
            .iter()
            .map(|l| {
                (
                    l["member"].as_str().unwrap(),
                    l["recorded"].as_bool().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            said,
            [
                ("m1", false),
                ("m2", false),
                ("m1", false),
                ("m2", false),
                ("m1", true),
                ("m2", true),
                ("m4", true)
            ]
        );
        assert!(lines.iter().all(|l| l["project"] == "P"));
        let asked: Vec<_> = lines.iter().map(|l| l["asked_by"].as_str()).collect();
        let mut expected = vec![Some("resend"); 6];
        expected.push(Some("host"));
        assert_eq!(asked, expected);
    }

    #[test]
    fn every_removal_is_logged_with_who_asked_for_it() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        let person = |id: &str| Member {
            id: id.into(),
            name: id.into(),
            admitted: true,
            ..Default::default()
        };
        h.room.members = ["m1", "m2", "m3", "boss"].map(person).to_vec();
        let relay = Stuck {
            members: vec![person("boss"), person("m3")],
            stuck: RefCell::new(vec!["m1".into()]),
            gone: RefCell::default(),
        };
        h.revoke("m1", &relay).unwrap_err();
        h.remove("m2", &relay, "owner", Some("boss")).unwrap();
        relay.stuck.borrow_mut().clear();
        h.shut(&relay, false).unwrap();
        let log = std::fs::read_to_string(d.path().join("room-removals.jsonl")).unwrap();
        let lines: Vec<serde_json::Value> = log
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        let said: Vec<_> = (lines.iter())
            .map(|l| {
                (
                    l["member"].as_str().unwrap(),
                    l["asked_by"].as_str().unwrap(),
                    l["owner"].as_str(),
                    l["error"].as_str(),
                )
            })
            .collect();
        assert_eq!(said[0], ("m1", "host", None, Some("m1: relay error")));
        assert_eq!(said[1], ("m2", "owner", Some("boss"), None));
        assert!(said.len() > 2, "closing the room removes the rest");
        assert!((said[2..].iter()).all(|l| l.1 == "close" && l.2.is_none()));
    }

    #[test]
    fn someone_removed_and_invited_again_waits_for_admit_and_can_be_let_in() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.revoke("m1", &sam()).unwrap();
        h.on_frame(relay_frame(SAM_BACK), &sous, &sam_back());
        assert!(matches!(&h.room.members[..], [m] if m.id == "m1" && !m.admitted));
        assert!(h.room.revoked.is_empty());
        assert!(HostRoom::load(d.path(), "P")
            .unwrap()
            .unwrap()
            .room
            .revoked
            .is_empty());
        let out = h.on_frame(
            send(
                &h,
                10,
                "m1",
                "c10",
                serde_json::json!({"text": "back again"}),
            ),
            &sous,
            &sam_back(),
        );
        assert_eq!(acks(&h, &out), vec![Ack::Waiting]);
        assert!(
            sous.sent.borrow().is_empty(),
            "nothing reaches agents before Admit"
        );
        h.admit("m1", &sous, &sam_back()).1.unwrap();
        assert!(h.room.members[0].admitted);
    }

    /// The relay's word to the project's creator that someone with no name came in.
    const NAMELESS_IN: &str = r#"{"v":1,"seq":9,"from":"relay","type":"member","body":"","member":"m2","name":"Someone with no name","role":"viewer","by":"address","joined":{"by":"address","at":1764720000000}}"#;

    fn by_email_invite() -> Came {
        Came {
            by: Some("address".into()),
            domain: None,
            at: 1764720000000,
        }
    }

    #[test]
    fn the_host_keeps_how_someone_with_no_name_came_in_until_they_have_one() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        h.on_frame(relay_frame(NAMELESS_IN), &sous, &FakeMembers(vec![]));
        assert_eq!(h.room.came.get("m2"), Some(&by_email_invite()));
        // Kept with the room, so it is still there after Yoke starts again.
        let saved = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert_eq!(saved.room.came.get("m2"), Some(&by_email_invite()));
        // Never part of the member list the host hands other members.
        assert!(!serde_json::to_string(&h.room.members)
            .unwrap()
            .contains("joined"));
        let named = NAMELESS_IN
            .replace(r#""seq":9"#, r#""seq":10"#)
            .replace("Someone with no name", "Ada")
            .replace(r#","joined":{"by":"address","at":1764720000000}"#, "");
        h.on_frame(relay_frame(&named), &sous, &FakeMembers(vec![]));
        assert!(h.room.came.is_empty());
    }

    #[test]
    fn someone_with_no_name_let_in_through_a_sharing_domain_is_admitted_and_their_way_in_kept() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        // Shown as having left through the domain before, as a lapsed address leaves them.
        h.room.left_domain.push(LeftDomain {
            id: "m2".into(),
            name: "Someone with no name".into(),
            photo: None,
            domain: "ibm.com".into(),
        });
        let through = NAMELESS_IN
            .replace(r#""by":"address","joined":{"by":"address","#, r#""invite":"domain:ibm.com","admitted":true,"by":"domain","joined":{"by":"domain","domain":"ibm.com","#);
        let came = Came {
            by: Some("domain".into()),
            domain: Some("ibm.com".into()),
            at: 1764720000000,
        };
        // The relay's own list has them in too, whether or not it is asked.
        let list = FakeMembers(vec![Member {
            id: "m2".into(),
            name: "Someone with no name".into(),
            admitted: true,
            role: RoomRole::Viewer,
            joined: Some(came.clone()),
            ..Default::default()
        }]);
        h.on_frame(relay_frame(&through), &sous, &list);
        assert!(h.member("m2").is_some_and(|m| m.admitted));
        assert!(h.room.left_domain.is_empty());
        assert_eq!(h.room.came.get("m2"), Some(&came));
    }

    #[test]
    fn the_member_list_says_how_someone_with_no_name_came_in_and_who_still_has_none() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let listed = |name: &str, joined: serde_json::Value| -> Member {
            let mut m = serde_json::json!({"id": "m2", "name": name, "role": "viewer"});
            if !joined.is_null() {
                m["joined"] = joined;
            }
            serde_json::from_value(m).unwrap()
        };
        let through = serde_json::json!({"by": "domain", "domain": "example.com", "at": 5});
        h.merge(vec![listed("Someone with no name", through)]);
        let came = Came {
            by: Some("domain".into()),
            domain: Some("example.com".into()),
            at: 5,
        };
        assert_eq!(h.room.came.get("m2"), Some(&came));
        h.merge(vec![listed("Ada", serde_json::Value::Null)]);
        assert!(h.room.came.is_empty());
        // Gone from the list: nothing is kept about them.
        h.merge(vec![listed(
            "Someone with no name",
            serde_json::json!({"at": 5}),
        )]);
        assert_eq!(h.room.came.get("m2").map(|c| c.at), Some(5));
        h.merge(vec![]);
        assert!(h.room.came.is_empty());
    }

    #[test]
    fn someone_with_no_name_the_member_list_leaves_out_keeps_how_they_came_in_while_they_stay() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        h.on_frame(relay_frame(NAMELESS_IN), &sous, &FakeMembers(vec![]));
        h.room.members[0].admitted = true;
        h.merge(Vec::new());
        assert_eq!(h.room.members.len(), 1);
        assert_eq!(h.room.came.get("m2"), Some(&by_email_invite()));
    }

    #[test]
    fn removing_someone_with_no_name_forgets_how_they_came_in() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        h.on_frame(relay_frame(NAMELESS_IN), &sous, &FakeMembers(vec![]));
        h.revoke("m2", &FakeMembers(vec![])).unwrap();
        assert!(h.room.came.is_empty());
    }

    #[test]
    fn a_member_frame_for_someone_removed_that_doesnt_say_returning_is_dropped() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.revoke("m1", &sam()).unwrap();
        // Sent before the removal, or by a relay that doesn't know the rule.
        h.on_frame(
            relay_frame(&SAM_BACK.replace(r#","returning":true"#, r#","admitted":true"#)),
            &sous,
            &sam(),
        );
        assert!(h.room.members.is_empty());
        assert_eq!(h.room.revoked, vec!["m1"]);
    }

    #[test]
    fn someone_back_after_a_removal_waits_for_admit_even_when_a_frame_says_admitted() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let (link, _) = h
            .link(RoomRole::Collaborator, &FakeLinks::default())
            .unwrap();
        assert!(
            h.link_admits(RoomRole::Collaborator, Some(&link.id)),
            "a live link would admit anyone else"
        );
        h.revoke("m1", &sam()).unwrap();
        let out = h.on_frame(
            relay_frame(&SAM_BACK.replace(
                r#""returning":true"#,
                r#""returning":true,"admitted":true,"role":"collaborator""#,
            )),
            &sous,
            &sam_back(),
        );
        assert!(out.is_empty(), "no room key on the relay's word");
        assert!(matches!(&h.room.members[..], [m] if m.id == "m1" && !m.admitted));
    }

    /// The relay's list once a reusable link of `role` let Sam back in after a removal: admitted,
    /// and still marked until the host's app takes him in.
    fn sam_back_by_link(role: RoomRole) -> FakeMembers {
        FakeMembers(vec![Member {
            id: "m1".into(),
            name: "Sam".into(),
            admitted: true,
            returning: true,
            role,
            ..Default::default()
        }])
    }

    /// The relay's frame for that, naming the invite or link `invite` he redeemed.
    fn sam_back_by_link_frame(role: &str, invite: &str) -> Frame {
        relay_frame(&SAM_BACK.replace(
            r#""returning":true"#,
            &format!(r#""returning":true,"admitted":true,"role":"{role}","invite":"{invite}""#),
        ))
    }

    #[test]
    fn someone_removed_back_through_a_live_link_of_their_role_is_let_in() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.link(RoomRole::Collaborator, &FakeLinks::default())
            .unwrap();
        h.revoke("m1", &sam()).unwrap();
        let back = sam_back_by_link(RoomRole::Collaborator);
        h.on_frame(sam_back_by_link_frame("collaborator", "l0"), &sous, &back);
        assert!(matches!(&h.room.members[..], [m] if m.id == "m1" && m.admitted));
        assert!(h.room.revoked.is_empty() && h.room.returned.is_empty());
        let out = h.on_frame(
            send(
                &h,
                10,
                "m1",
                "c10",
                serde_json::json!({"text": "back again"}),
            ),
            &sous,
            &back,
        );
        assert_ne!(acks(&h, &out), vec![Ack::Waiting]);
        assert_eq!(
            sous.sent.borrow().len(),
            1,
            "their message reaches the agents"
        );
    }

    #[test]
    fn someone_removed_back_through_a_link_waits_when_the_host_holds_none_of_their_role() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        // A Viewer link only: the relay's word that a Collaborator link let him in isn't the host's.
        h.link(RoomRole::Viewer, &FakeLinks::default()).unwrap();
        h.revoke("m1", &sam()).unwrap();
        let out = h.on_frame(
            sam_back_by_link_frame("collaborator", "l0"),
            &sous,
            &sam_back_by_link(RoomRole::Collaborator),
        );
        assert!(out.is_empty());
        assert!(matches!(&h.room.members[..], [m] if m.id == "m1" && !m.admitted));
        assert_eq!(h.room.returned, vec!["m1"]);
    }

    #[test]
    fn someone_removed_back_on_an_invite_that_isnt_the_hosts_link_waits_even_if_the_relay_says_admitted(
    ) {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        // The host holds a live Collaborator link, but the frame names another invite: a
        // single-use one, which only the host's own Admit may let in.
        h.link(RoomRole::Collaborator, &FakeLinks::default())
            .unwrap();
        h.revoke("m1", &sam()).unwrap();
        let back = sam_back_by_link(RoomRole::Collaborator);
        for invite in ["00000000000000aa", ""] {
            let frame = if invite.is_empty() {
                relay_frame(&SAM_BACK.replace(
                    r#""returning":true"#,
                    r#""returning":true,"admitted":true,"role":"collaborator""#,
                ))
            } else {
                sam_back_by_link_frame("collaborator", invite)
            };
            assert!(h.on_frame(frame, &sous, &back).is_empty(), "{invite:?}");
            assert!(matches!(&h.room.members[..], [m] if m.id == "m1" && !m.admitted));
            assert_eq!(h.room.returned, vec!["m1"]);
        }
    }

    #[test]
    fn a_link_return_frame_on_its_way_before_a_new_removal_doesnt_let_them_in() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.link(RoomRole::Collaborator, &FakeLinks::default())
            .unwrap();
        h.revoke("m1", &sam()).unwrap();
        // The relay no longer lists him: the host removed him again after the frame was sent.
        let others = FakeMembers(vec![Member {
            id: "m2".into(),
            name: "Ada".into(),
            ..Default::default()
        }]);
        let out = h.on_frame(sam_back_by_link_frame("collaborator", "l0"), &sous, &others);
        assert!(out.is_empty());
        assert!(!h.room.members.iter().any(|m| m.id == "m1"));
        assert_eq!(h.room.revoked, vec!["m1"]);
    }

    #[test]
    fn a_returning_frame_on_its_way_before_a_new_removal_doesnt_undo_it() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.revoke("m1", &sam()).unwrap();
        h.on_frame(relay_frame(SAM_BACK), &sous, &sam_back());
        assert!(h.room.revoked.is_empty());
        // Removed again while waiting; a frame from before that comes in after it.
        h.revoke("m1", &sam_back()).unwrap();
        let gone = FakeMembers(vec![Member {
            id: "m2".into(),
            name: "Rae".into(),
            ..Default::default()
        }]);
        h.on_frame(
            relay_frame(&SAM_BACK.replace(r#""seq":9"#, r#""seq":10"#)),
            &sous,
            &gone,
        );
        assert!(h.room.members.iter().all(|m| m.id != "m1"));
        assert_eq!(h.room.revoked, vec!["m1"]);
        // And when the relay can't be asked, they stay out too.
        h.on_frame(
            relay_frame(&SAM_BACK.replace(r#""seq":9"#, r#""seq":11"#)),
            &sous,
            &FakeMembers(vec![]),
        );
        assert_eq!(h.room.revoked, vec!["m1"]);
    }

    #[test]
    fn an_older_admitting_frame_doesnt_let_someone_back_in_before_the_hosts_admit() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.link(RoomRole::Collaborator, &FakeLinks::default())
            .unwrap();
        h.revoke("m1", &sam()).unwrap();
        h.on_frame(relay_frame(SAM_BACK), &sous, &sam_back());
        assert_eq!(h.room.returned, vec!["m1"]);
        // Their reusable-link join from before the removal, still on its way.
        let old = r#"{"v":1,"seq":10,"from":"relay","type":"member","body":"","member":"m1","name":"Sam","role":"collaborator","admitted":true}"#;
        assert!(h.on_frame(relay_frame(old), &sous, &sam_back()).is_empty());
        assert!(matches!(&h.room.members[..], [m] if m.id == "m1" && !m.admitted));
        let out = h.on_frame(
            send(
                &h,
                11,
                "m1",
                "c11",
                serde_json::json!({"text": "hello again"}),
            ),
            &sous,
            &sam_back(),
        );
        assert_eq!(acks(&h, &out), vec![Ack::Waiting]);
        assert!(sous.sent.borrow().is_empty());
        // The host's Admit ends it; a later removal starts over.
        h.admit("m1", &sous, &sam_back()).1.unwrap();
        assert!(h.room.members[0].admitted && h.room.returned.is_empty());
        h.revoke("m1", &sam()).unwrap();
        assert!(h.room.returned.is_empty() && h.room.revoked == vec!["m1"]);
    }

    #[test]
    fn a_returning_frame_takes_the_role_from_the_relays_list_not_its_own() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.revoke("m1", &sam()).unwrap();
        let owner = FakeMembers(vec![Member {
            id: "m1".into(),
            name: "Sam".into(),
            role: RoomRole::Owner,
            returning: true,
            asked_again: false,
            addressed: None,
            joined: None,
            ..Default::default()
        }]);
        h.on_frame(
            relay_frame(
                &SAM_BACK.replace(r#""returning":true"#, r#""returning":true,"role":"viewer""#),
            ),
            &sous,
            &owner,
        );
        assert!(matches!(&h.room.members[..], [m] if m.role == RoomRole::Owner && !m.admitted));
    }

    #[test]
    fn a_key_ask_from_someone_whose_return_wasnt_confirmed_asks_the_relay_again() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = linked_room(d.path());
        let first = link_token(&mut h);
        let (_, ask) = key_ask(&h, 1, "m1", &first);
        h.on_frame(ask, &sous, &sam());
        h.admit("m1", &sous, &sam()).1.unwrap();
        h.revoke("m1", &sam()).unwrap();
        // Back through a new invite, while the relay can't be asked.
        h.on_frame(
            relay_frame(&SAM_BACK.replace(r#""seq":9"#, r#""seq":20"#)),
            &sous,
            &FakeMembers(vec![]),
        );
        assert_eq!(h.room.revoked, vec!["m1"]);
        let second = link_token(&mut h);
        let (two, ask) = key_ask(&h, 21, "m1", &second);
        h.on_frame(ask, &sous, &sam_back());
        assert!(matches!(&h.room.members[..], [m] if m.id == "m1" && !m.admitted));
        // One Admit, and the key goes to the ask they made.
        let (frames, done) = h.admit("m1", &sous, &sam_back());
        done.unwrap();
        assert!(hands_key(&h, &frames, &two, &second));
    }

    #[test]
    fn a_key_ask_that_comes_while_the_relay_cant_be_asked_is_kept_for_the_hosts_admit() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = linked_room(d.path());
        let first = link_token(&mut h);
        let (_, ask) = key_ask(&h, 1, "m1", &first);
        h.on_frame(ask, &sous, &sam());
        h.admit("m1", &sous, &sam()).1.unwrap();
        h.revoke("m1", &sam()).unwrap();
        let second = link_token(&mut h);
        let (two, ask) = key_ask(&h, 21, "m1", &second);
        // The relay can't be asked when the ask comes: they stay out, but the ask is kept.
        assert!(h.on_frame(ask, &sous, &FakeMembers(vec![])).is_empty());
        assert_eq!(h.room.revoked, vec!["m1"]);
        assert!(h.room.members.is_empty());
        // A later read confirms the return, and one Admit hands them the key.
        h.refresh(&sam_back()).unwrap();
        let (frames, done) = h.admit("m1", &sous, &sam_back());
        done.unwrap();
        assert!(hands_key(&h, &frames, &two, &second));
    }

    #[test]
    fn a_buffered_frame_for_a_returnee_cant_change_their_role() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.revoke("m1", &sam()).unwrap();
        let owner = FakeMembers(vec![Member {
            id: "m1".into(),
            name: "Sam".into(),
            role: RoomRole::Owner,
            returning: true,
            asked_again: false,
            addressed: None,
            joined: None,
            ..Default::default()
        }]);
        h.refresh(&owner).unwrap();
        let viewer = r#"{"v":1,"seq":12,"from":"relay","type":"member","body":"","member":"m1","name":"Sam","role":"viewer"}"#;
        h.on_frame(relay_frame(viewer), &sous, &FakeMembers(vec![]));
        assert!(matches!(&h.room.members[..], [m] if m.role == RoomRole::Owner && !m.admitted));
    }

    #[test]
    fn a_return_after_a_removal_whose_answer_was_lost_waits_for_admit() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        // The relay removed them, but the answer never came: here they are still admitted.
        let mut h = admitted(d.path(), &sous);
        assert!(h.room.members[0].admitted);
        h.room.missed.insert(0, BTreeSet::from(["m1".to_string()]));
        h.on_frame(relay_frame(SAM_BACK), &sous, &sam_back());
        assert!(matches!(&h.room.members[..], [m] if m.id == "m1" && !m.admitted));
        assert_eq!(h.room.returned, vec!["m1"]);
        assert!(h.room.missed.is_empty(), "nothing from before the removal");

        // What they miss from then on stays owed when the relay says again that they came back.
        h.room.missed.insert(1, BTreeSet::from(["m1".to_string()]));
        h.on_frame(relay_frame(SAM_BACK), &sous, &sam_back());
        assert_eq!(h.room.missed.keys().collect::<Vec<_>>(), [&1]);
    }

    #[test]
    fn a_list_read_before_the_hosts_admit_doesnt_make_them_a_returnee_again() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.revoke("m1", &sam()).unwrap();
        h.refresh(&sam_back()).unwrap();
        let before = h.changes();
        h.admit("m1", &sous, &sam_back()).1.unwrap();
        h.merge_read(sam_back().0, before);
        assert!(h.room.members[0].admitted && h.room.returned.is_empty());
    }

    #[test]
    fn each_relay_member_read_is_kept_in_a_plain_file_without_photos_and_goes_with_the_room() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let file = d
            .path()
            .join("room-members")
            .join(format!("{}.json", h.room.project));
        // Removed on the relay, which recorded it; then back through an invite, with a photo.
        h.revoke("m1", &Recording::new(true, Vec::new())).unwrap();
        let back = FakeMembers(vec![Member {
            id: "m1".into(),
            name: "Sam".into(),
            photo: Some("https://img.clerk.com/sam".into()),
            role: RoomRole::Viewer,
            returning: true,
            ..Default::default()
        }]);
        let before = h.changes();
        h.revoke("m2", &Recording::new(false, Vec::new())).unwrap();
        h.merge_read(back.0.clone(), before);
        let text = std::fs::read_to_string(&file).unwrap();
        let read: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(read["project"], h.room.project.as_str());
        assert_eq!(read["room"], h.room.room.as_str());
        assert_eq!(read["raced_a_change"], true);
        assert_eq!(
            read["relay"],
            serde_json::json!([
                {"id": "m1", "name": "Sam", "role": "viewer", "admitted": false, "returning": true}
            ])
        );
        assert_eq!(
            read["removed"],
            serde_json::json!([
                {"id": "m1", "relay_recorded": true},
                {"id": "m2", "relay_recorded": false}
            ])
        );
        assert!(read["read_at"].as_u64().unwrap() > 0);
        assert!(!text.contains("img.clerk.com"), "{text}");
        let mode = std::fs::metadata(&file).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "this account's alone, as the room's own file");
        // The next read replaces it; closing the room deletes it with the room's own file.
        h.merge_read(Vec::new(), h.changes());
        let read: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(read["relay"], serde_json::json!([]));
        assert_eq!(read["raced_a_change"], false);
        let half_written = file.with_extension("tmp");
        std::fs::write(&half_written, "{").unwrap();
        h.close().unwrap();
        assert!(!file.exists() && !half_written.exists());
        // A read that lands after the room closed writes nothing.
        h.merge_read(back.0, h.changes());
        assert!(!file.exists());
    }

    #[test]
    fn a_member_list_read_never_keeps_a_loose_or_half_written_copy() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let file = members_path(d.path(), &h.room.project);
        let tmp = file.with_extension("tmp");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        // A copy a failed write left, readable by everyone on the Mac.
        std::fs::write(&tmp, "{").unwrap();
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o644)).unwrap();
        h.merge_read(sam().0, h.changes());
        let mode = std::fs::metadata(&file).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert!(!tmp.exists());
        // A write that can't land (a folder where the read goes) leaves no copy behind.
        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir(&file).unwrap();
        h.merge_read(sam().0, h.changes());
        assert!(!tmp.exists());
    }

    #[test]
    fn a_returnee_who_stops_waiting_is_removed_again_here_as_on_the_relay() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.revoke("m1", &sam()).unwrap();
        h.refresh(&sam_back()).unwrap();
        h.on_frame(
            relay_frame(r#"{"v":1,"seq":13,"from":"relay","type":"member","body":"","member":"m1","left":true}"#),
            &sous,
            &sam_back(),
        );
        assert!(h.room.members.is_empty() && h.room.returned.is_empty());
        assert_eq!(h.room.revoked, vec!["m1"]);
        // A list read from before they left can't bring them back.
        let before = h.changes() - 1;
        h.merge_read(sam_back().0, before);
        assert!(h.room.members.is_empty() && h.room.revoked == vec!["m1"]);
    }

    #[test]
    fn a_host_back_after_the_member_frame_aged_out_still_sees_them_waiting() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.revoke("m1", &sam()).unwrap();
        // Days later, only the member list says so.
        let back: Member = serde_json::from_value(
            serde_json::json!({"id": "m1", "name": "Sam", "returning": true}),
        )
        .unwrap();
        h.merge(vec![back]);
        assert!(matches!(&h.room.members[..], [m] if m.id == "m1" && !m.admitted));
        assert!(h.room.revoked.is_empty());
        // Never kept with the room: the next read says it again, or not.
        assert!(!std::fs::read_to_string(path(d.path(), "P"))
            .unwrap()
            .contains("returning"));
    }

    #[test]
    fn a_list_read_before_a_removal_doesnt_bring_them_back() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let back: Member = serde_json::from_value(
            serde_json::json!({"id": "m1", "name": "Sam", "returning": true}),
        )
        .unwrap();
        // Read without the room held; the host removes them before it is taken in.
        let before = h.changes();
        h.revoke("m1", &sam()).unwrap();
        h.merge_read(vec![back.clone()], before);
        assert!(h.room.members.is_empty());
        assert_eq!(h.room.revoked, vec!["m1"]);
        // A read after the removal counts.
        let before = h.changes();
        h.merge_read(vec![back], before);
        assert!(matches!(&h.room.members[..], [m] if m.id == "m1" && !m.admitted));
    }

    #[test]
    fn a_list_read_before_someone_joined_doesnt_drop_them() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let ada = Member {
            id: "m9".into(),
            name: "Ada".into(),
            ..Default::default()
        };
        // Read without the room held; meanwhile a Refresh takes in a newer list that has Ada,
        // and she sends something while she waits.
        let before = h.changes();
        h.merge(vec![sam().0[0].clone(), ada.clone()]);
        h.on_frame(
            send(&h, 1, "m9", "c1", serde_json::json!({"text": "hi"})),
            &sous,
            &FakeMembers(vec![sam().0[0].clone(), ada.clone()]),
        );
        h.merge_read(sam().0, before);
        let ids: Vec<_> = h.room.members.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["m1", "m9"]);
        assert_eq!(h.room.held.len(), 1);
        // A list read after she joined that no longer has her: she stopped waiting.
        let before = h.changes();
        h.merge_read(sam().0, before);
        assert!(matches!(&h.room.members[..], [m] if m.id == "m1"));
        assert!(h.room.held.is_empty());
    }

    #[test]
    fn someone_waiting_when_a_project_moves_keeps_their_place_while_people_are_sent_on() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        h.refresh(&m1_waiting()).unwrap();
        h.on_frame(
            send(&h, 1, "m1", "c1", serde_json::json!({"text": "hi"})),
            &sous,
            &m1_waiting(),
        );
        let now = crate::chat::now_ms();
        h.room = (h.room).moved_to("https://yoke.is", "r2", "org", "user_host", now);
        // The new relay hasn't seen them yet.
        h.merge(Vec::new());
        assert_eq!((h.room.members.len(), h.room.held.len()), (1, 1));
        // Nobody is sent on any more: they aren't coming.
        h.room.moved_from.as_mut().unwrap().at = now - MOVED_FORWARD_MS;
        h.merge(Vec::new());
        assert_eq!((h.room.members.len(), h.room.held.len()), (0, 0));
    }

    #[test]
    fn a_returnee_the_list_no_longer_has_is_removed_again_and_others_still_come_back() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        let rae = Member {
            id: "m2".into(),
            name: "Rae".into(),
            ..Default::default()
        };
        h.merge(vec![sam().0[0].clone(), rae.clone()]);
        h.admit("m2", &sous, &FakeMembers(vec![rae.clone()]))
            .1
            .unwrap();
        h.revoke("m1", &sam()).unwrap();
        h.revoke("m2", &sam()).unwrap();
        h.refresh(&sam_back()).unwrap();
        assert_eq!(h.room.returned, vec!["m1"]);
        // Sam's invite lapsed while the host was away; Rae came back through hers.
        let before = h.changes();
        h.merge_read(
            vec![Member {
                returning: true,
                ..rae
            }],
            before,
        );
        let ids: Vec<_> = h.room.members.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["m2"]);
        assert!(!h.room.members[0].admitted);
        assert_eq!(h.room.returned, vec!["m2"]);
        assert_eq!(h.room.revoked, vec!["m1"]);
    }

    #[test]
    fn a_big_board_is_capped_to_fit_a_frame_open_beads_first() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        let bead = |i: usize, status: &str| serde_json::json!({"id": format!("b-{i}"), "status": status, "description": "x".repeat(1_500)});
        let board: Vec<_> = (0..300)
            .map(|i| bead(i, if i % 3 == 0 { "open" } else { "closed" }))
            .collect();
        let f = h
            .snapshot("beads", &serde_json::Value::Array(board))
            .unwrap();
        assert!(f.body.as_ref().unwrap().len() <= 256 * 1024);
        let (_, plain) = h
            .key
            .open(Sender::Host, "beads", "r1", f.body.as_deref().unwrap())
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&plain).unwrap();
        let kept = v["beads"].as_array().unwrap();
        assert_eq!(kept.len() + v["omitted"].as_u64().unwrap() as usize, 300);
        assert!(v["omitted"].as_u64().unwrap() > 0);
        assert_eq!(
            kept.iter().filter(|b| b["status"] == "open").count(),
            100,
            "every open bead kept"
        );
        assert_eq!(v["omitted_open"], 0, "only closed beads were left out");
    }

    #[test]
    fn an_overlong_event_is_cut_to_fit_a_frame() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        let long = Event::Reply {
            id: "T".into(),
            at: 1,
            file: "T.md".into(),
            seq: None,
            from: None,
            is_final: true,
            text: "é".repeat(200_000),
        };
        let out = h.broadcast(&[long]);
        assert!(out[0].body.as_ref().unwrap().len() <= 256 * 1024);
        let (_, plain) = h
            .key
            .open(Sender::Host, "event", "r1", out[0].body.as_deref().unwrap())
            .unwrap();
        assert!(
            matches!(serde_json::from_slice(&plain).unwrap(), Event::Reply { text, .. } if text.ends_with("[Cut here: too long to share.]"))
        );
    }

    #[test]
    fn an_event_full_of_escaped_characters_or_a_huge_context_still_fits() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        let sent = |text: String| Event::Sent {
            ticket: None,
            group_id: None,
            unwatched: false,
            id: "U".into(),
            at: 2,
            text,
            to: "P".into(),
            label: "P".into(),
            cook: None,
            context: Some("c".repeat(300_000)),
            author: Default::default(),
        };
        let escaped = Event::Reply {
            id: "T".into(),
            at: 1,
            file: "T.md".into(),
            seq: None,
            from: None,
            is_final: true,
            text: "\"\n\u{1}".repeat(70_000),
        };
        let huge_label = Event::Bot {
            id: "B".into(),
            at: 3,
            alias: "a".repeat(300_000),
            role: "note".into(),
            from: String::new(),
            text: "x".into(),
            author: Default::default(),
        };
        let events = [
            escaped,
            sent("short and whole".into()),
            sent("y".repeat(300_000)),
            huge_label,
        ];
        let out = h.broadcast(&events);
        assert_eq!(out.len(), 3, "the one that can't fit at all is skipped");
        let texts: Vec<(String, Option<String>, usize)> = out
            .iter()
            .map(|f| {
                assert!(f.body.as_ref().unwrap().len() <= 256 * 1024);
                let (_, plain) = h
                    .key
                    .open(Sender::Host, "event", "r1", f.body.as_deref().unwrap())
                    .unwrap();
                match serde_json::from_slice(&plain).unwrap() {
                    Event::Sent { text, context, .. } => (text, context, plain.len()),
                    Event::Reply { text, .. } => (text, None, plain.len()),
                    e => panic!("{e:?}"),
                }
            })
            .collect();
        // Cut by its escaped size: as much kept as fits, not emptied.
        assert!(
            texts[0].0.starts_with("\"\n\u{1}")
                && texts[0].0.ends_with("[Cut here: too long to share.]")
        );
        assert!(texts[0].2 > MAX_PLAIN - 20, "nearly full: {}", texts[0].2);
        // A whole text keeps itself; only the context goes, and says so.
        assert!(
            texts[1].1.is_none()
                && texts[1].0.starts_with("short and whole")
                && !texts[1].0.contains("Cut here")
                && texts[1].0.contains("context was too long")
        );
        // Both too long: both notes survive the cut.
        assert!(texts[2].0.contains("Cut here") && texts[2].0.contains("context was too long"));
    }

    #[test]
    fn oversized_room_images_become_notices_instead_of_partial_base64() {
        let event = Event::Posted {
            id: "M".into(),
            at: 1,
            file: "M.md".into(),
            text: format!(
                "Choose A\n\n![A](data:image/png;base64,{})",
                "a".repeat(MAX_PLAIN)
            ),
            by_concierge: false,
            answers: None,
        };
        let Event::Posted { text, .. } = fit_event(event).unwrap() else {
            panic!("posted event");
        };
        assert!(text.contains("[Image not shown: too large to share]"));
        assert!(!text.contains("base64,"));
    }

    #[test]
    fn a_full_window_screenshot_reaches_the_room_smaller() {
        use base64::Engine;
        // A real 2400x1350 screenshot of the board: about 194 KB as a data URL.
        let png = include_bytes!("../../test-fixtures/room-screenshot.png");
        let data = base64::engine::general_purpose::STANDARD.encode(png);
        let event = Event::Posted {
            id: "M".into(),
            at: 1,
            file: "M.md".into(),
            text: format!("Here is the board.\n\n![Board](data:image/png;base64,{data})\n\nDone."),
            by_concierge: false,
            answers: None,
        };
        assert!(serde_json::to_string(&event).unwrap().len() > MAX_PLAIN);
        let fitted = fit_event(shrunk(vec![event], &|| false).remove(0)).unwrap();
        assert!(serde_json::to_string(&fitted).unwrap().len() <= MAX_PLAIN);
        let Event::Posted { text, .. } = fitted else {
            panic!("posted event");
        };
        assert!(
            !text.contains("[Image not shown"),
            "{}",
            &text[..200.min(text.len())]
        );
        assert!(text.starts_with("Here is the board.\n\n![Board](data:image/"));
        assert!(text.ends_with(")\n\nDone."));
        let url = &text[text.find("data:").unwrap()..text.rfind(')').unwrap()];
        let (w, h) = crate::chat::image_size(url).expect("a readable image");
        assert!(w >= 1280 && w * 1350 / 2400 == h, "{w}x{h}");

        // With text leaving it a few kilobytes, no size fits: the guest is told plainly.
        let crowded = Event::Posted {
            id: "N".into(),
            at: 1,
            file: "N.md".into(),
            text: format!(
                "{}\n\n![Board](data:image/png;base64,{data})",
                "a".repeat(MAX_PLAIN - 5_000)
            ),
            by_concierge: false,
            answers: None,
        };
        let crowded = shrunk(vec![crowded], &|| false).remove(0);
        let Event::Posted { text, .. } = fit_event(crowded).unwrap() else {
            panic!("posted event");
        };
        assert!(text.ends_with("[Image not shown: too large to share]"));
        assert!(!text.contains("base64,"));
    }

    /// `events` after `Gathered::shrink` from the first.
    fn shrunk(events: Vec<Event>, give_up: &dyn Fn() -> bool) -> Vec<Event> {
        let mut g = Gathered {
            again: BTreeSet::new(),
            looked: false,
            events: Some(events),
            snapshots: Vec::new(),
            picks: None,
            accountable: None,
            asks: BTreeMap::new(),
        };
        g.shrink(0, &BTreeSet::new(), give_up);
        g.events.unwrap()
    }

    #[test]
    fn a_look_at_the_tasks_with_an_older_thread_than_shared_shares_nothing_twice() {
        let d = tempfile::tempdir().unwrap();
        let mut h = admitted(d.path(), &FakeSous::default());
        let posted = |n: u64| Event::Posted {
            id: format!("p{n}"),
            at: n,
            file: format!("p{n}.md"),
            text: format!("post {n}"),
            by_concierge: false,
            answers: None,
        };
        let read = |looked, n| Gathered {
            again: BTreeSet::new(),
            looked,
            events: Some((0..n).map(posted).collect()),
            snapshots: Vec::new(),
            picks: None,
            accountable: None,
            asks: BTreeMap::new(),
        };
        let mut shared = |g| h.apply(g).iter().filter(|f| f.kind == "event").count();
        assert_eq!(shared(read(false, 3)), 3);
        assert_eq!(shared(read(true, 1)), 0);
        assert_eq!(shared(read(false, 3)), 0);
        assert_eq!(shared(read(true, 4)), 1);
    }

    #[test]
    fn shrinking_screenshots_stops_at_its_deadline_and_the_rest_get_the_notice() {
        use base64::Engine;
        let png = include_bytes!("../../test-fixtures/room-screenshot.png");
        let data = base64::engine::general_purpose::STANDARD.encode(png);
        let shot = |id: &str| Event::Posted {
            id: id.into(),
            at: 1,
            file: format!("{id}.md"),
            text: format!("![Board](data:image/png;base64,{data})"),
            by_concierge: false,
            answers: None,
        };
        let events: Vec<Event> = ["A", "B", "C", "D", "E"].map(shot).into();
        // A deadline already spent (or a stop already pressed) starts no conversion at all.
        assert_eq!(shrunk(events.clone(), &|| true), events);
        // One that runs out mid-batch cuts the conversion short and starts no other. Counted, not
        // timed: it is asked before the first image, before that image's conversion, and then
        // while the conversion runs.
        let asked = std::cell::Cell::new(0);
        let out = shrunk(events.clone(), &|| asked.replace(asked.get() + 1) >= 2);
        assert_eq!(out, events);
        for event in out {
            let Event::Posted { text, .. } = fit_event(event).unwrap() else {
                panic!("posted event");
            };
            assert_eq!(text, "[Image not shown: too large to share]");
        }
    }

    #[test]
    fn a_line_to_go_again_waits_for_the_next_look_when_time_runs_out_on_its_picture() {
        // Which of two lines are done with when time runs out during the `nth` picture, from 1.
        let done = |nth: usize| {
            let mut g = gather(&FakeSous::default(), false, &|_| Vec::new());
            let big = |id: &str| Event::Posted {
                id: id.into(),
                at: 1,
                file: format!("{id}.md"),
                text: "x".repeat(MAX_PLAIN + 1),
                by_concierge: false,
                answers: None,
            };
            g.events = Some(["A", "B"].map(big).into());
            let pictures = std::cell::Cell::new(0);
            let smaller = |_: &str, _: usize| {
                pictures.set(pictures.get() + 1);
                "small".to_string()
            };
            let out_of_time = || pictures.get() >= nth;
            g.shrink_by(2, &BTreeSet::from([0, 1]), &out_of_time, &smaller);
            g.again.into_iter().collect::<Vec<_>>()
        };
        assert_eq!(done(3), [0, 1]);
        assert_eq!(done(2), [0], "the second waits");
        assert_eq!(done(1), [0], "the first had all the time there is");
        assert_eq!(done(0), [0; 0], "no time at all");
    }

    #[test]
    fn an_event_with_no_room_left_for_the_cut_note_is_skipped() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        let bot = |alias: String, text: String| Event::Bot {
            id: "B".into(),
            at: 3,
            alias,
            role: "note".into(),
            from: String::new(),
            text,
            author: Default::default(),
        };
        let bare = serde_json::to_string(&bot(String::new(), String::new()))
            .unwrap()
            .len();
        let e = bot("a".repeat(MAX_PLAIN - bare - 10), "x".repeat(100));
        assert!(h.broadcast(&[e]).is_empty());
    }

    #[test]
    fn hold_queues_a_message_until_the_host_approves_it() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.room.auto_approve = false;
        let out = h.on_frame(
            send(&h, 1, "m1", "c1", serde_json::json!({"text": "deploy it"})),
            &sous,
            &sam(),
        );
        let out2 = h.on_frame(
            send(&h, 2, "m1", "c2", serde_json::json!({"text": "and this"})),
            &sous,
            &sam(),
        );
        assert_eq!(
            (acks(&h, &out), acks(&h, &out2)),
            (
                vec![Ack::Held { error: None }],
                vec![Ack::Held { error: None }]
            )
        );
        assert!(sous.sent.borrow().is_empty());
        let (out, ok) = h.approve("m1", "c1", &sous);
        ok.unwrap();
        assert!(matches!(&acks(&h, &out)[..], [Ack::Sent { .. }]));
        let (out, denied) = h.discard("m1", "c2", &sous);
        denied.unwrap();
        assert!(matches!(&acks(&h, &out)[..], [Ack::Refused { .. }]));
        assert_eq!(
            sous.sent
                .borrow()
                .iter()
                .map(|s| s.0.as_str())
                .collect::<Vec<_>>(),
            vec!["deploy it"]
        );
        assert!(h.room.held.is_empty());
    }

    #[test]
    fn a_failed_ticket_is_final_for_its_id_held_or_not() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        *sous.fail.borrow_mut() = Some("kitchen down".into());
        let a = h.on_frame(
            send(&h, 1, "m1", "c1", serde_json::json!({"text": "hi"})),
            &sous,
            &sam(),
        );
        *sous.fail.borrow_mut() = None;
        let b = h.on_frame(
            send(&h, 2, "m1", "c1", serde_json::json!({"text": "hi"})),
            &sous,
            &sam(),
        );
        assert!(matches!(&acks(&h, &a)[..], [Ack::Failed { .. }]));
        assert_eq!(acks(&h, &a), acks(&h, &b), "never ticketed twice");
        assert!(sous.sent.borrow().is_empty());

        h.room.auto_approve = false;
        h.on_frame(
            send(&h, 3, "m1", "c2", serde_json::json!({"text": "held"})),
            &sous,
            &sam(),
        );
        *sous.fail.borrow_mut() = Some("kitchen down".into());
        let (out, err) = h.approve("m1", "c2", &sous);
        // It may have reached the agent before it failed, so neither side is told it didn't.
        assert_eq!(
            err.unwrap_err(),
            "Sam's message may not have gone (kitchen down); they can send it again"
        );
        assert!(matches!(&acks(&h, &out)[..], [Ack::Failed { .. }]));
        assert!(h.room.held.is_empty());
    }

    #[test]
    fn slow_comment_reads_stop_starting_once_a_look_has_spent_its_time() {
        let sous = FakeSous::default();
        sous.read_takes.set(std::time::Duration::from_millis(700));
        *sous.beads.borrow_mut() = serde_json::json!([]);
        let due: Vec<String> = (1..=8).map(|n| format!("t{n}")).collect();
        let started = std::time::Instant::now();
        let found = gather(&sous, true, &|_| due.clone());
        // The session thread answers the relay between looks: a bulk close on a slow tracker
        // mustn't hold it past HOST_GONE_AFTER. The tasks not read are absent, so they stay due.
        assert!(
            started.elapsed() < std::time::Duration::from_secs(4),
            "{:?}",
            started.elapsed()
        );
        let read: Vec<_> = found.asks.keys().cloned().collect();
        assert!(!read.is_empty() && read.len() < due.len(), "{read:?}");
        assert_eq!(read, due[..read.len()]);
    }

    #[test]
    fn a_guest_whose_ask_a_tasks_comment_cites_is_told_when_it_is_done() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        *sous.picks.borrow_mut() = Some(d.path().to_path_buf());
        let mut h = admitted(d.path(), &sous);
        *sous.events.borrow_mut() = vec![Event::Sent {
            ticket: None,
            group_id: None,
            unwatched: false,
            id: "01SAM".into(),
            at: 0,
            text: "Make it blue too".into(),
            to: "P".into(),
            label: "AD".into(),
            cook: None,
            context: None,
            author: Author::guest("m1", "Sam"),
        }];
        sous.comments.borrow_mut().insert(
            "t1".into(),
            vec!["Sam asked for this too: msg-01SAM".into()],
        );
        let tasks = |t1: &str| serde_json::json!([{"id": "t1", "status": t1}, {"id": "t2", "status": "open"}]);
        *sous.beads.borrow_mut() = tasks("open");
        h.tick(&sous, true);
        // Comments are read only for a task that just became blocked or done, and only once.
        assert!(sous.asked.borrow().is_empty());
        *sous.beads.borrow_mut() = tasks("closed");
        h.tick(&sous, true);
        h.tick(&sous, true);
        assert_eq!(*sous.asked.borrow(), [["t1"]]);
        let latest = &h.room.changes.latest;
        assert_eq!(
            serde_json::json!(latest[0].tell),
            serde_json::json!({"m1": "asked"})
        );
    }

    #[test]
    fn a_closed_room_handles_and_saves_nothing_more() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = admitted(d.path(), &sous);
        h.close().unwrap();
        assert!(!path(d.path(), "P").exists());
        // What a socket thread still running would do next.
        *sous.events.borrow_mut() = vec![sous.send("x", None, &Author::default(), None).unwrap()];
        assert!(h.tick(&sous, true).is_empty());
        assert!(h
            .on_frame(
                send(&h, 1, "m1", "c1", serde_json::json!({"text": "hi"})),
                &sous,
                &sam()
            )
            .is_empty());
        h.room.auto_approve = false;
        assert!(!path(d.path(), "P").exists());
        assert_eq!(sous.sent.borrow().len(), 1);
    }

    #[test]
    fn private_agent_chat_and_yokes_notices_to_agents_are_not_shared_with_room_guests() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        let agent: Event = serde_json::from_value(serde_json::json!({
            "type":"agent_chat", "id":"a", "at":1,
            "from":{"name":"AD","project":"P"}, "to":{"name":"AP","project":"R"},
            "text":"private agent task", "file":"private-request.md"
        }))
        .unwrap();
        let human = Event::Posted {
            id: "human".into(),
            at: 2,
            file: "update.md".into(),
            text: "Public update".into(),
            by_concierge: false,
            answers: None,
        };
        let notice: Event = serde_json::from_value(serde_json::json!({
            "type":"sent", "id":"n", "at":3, "text":"@fern task-1 (Ship it) is done.",
            "to":"P", "label":"fern", "cook":"fern", "unwatched":true,
            "author":{"name":"Yoke","role":"notice"}
        }))
        .unwrap();
        let events = vec![agent, notice, human];
        let frames = h.broadcast(&events);
        assert_eq!(frames.len(), 1);
        let (_, bytes) = h
            .key
            .open(
                Sender::Host,
                "event",
                "r1",
                frames[0].body.as_deref().unwrap(),
            )
            .unwrap();
        assert!(
            matches!(serde_json::from_slice::<Event>(&bytes).unwrap(), Event::Posted { text, .. } if text == "Public update")
        );
        assert!(h.broadcast(&events).is_empty());
        assert_eq!(h.room.shown, 3);
    }

    #[test]
    fn the_hosts_imessages_and_their_answers_are_not_shared_with_room_guests() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        let from = crate::chat::FromImessage {
            chat: "cht_1".into(),
            message: "msg_1".into(),
            sent: Some("2026-12-21T02:00:00Z".into()),
        };
        let private: Event = serde_json::from_value(serde_json::json!({
            "type":"sent", "id":"i", "at":1, "to":"P", "label":"AP",
            "text": crate::chat::imessage_text(&from, "private words")
        }))
        .unwrap();
        let answer: Event =
            serde_json::from_value(serde_json::json!({"type":"reply","id":"i","at":2,
            "file":"i.md","seq":null,"is_final":true,"text":"private answer"}))
            .unwrap();
        let human = Event::Posted {
            id: "human".into(),
            at: 3,
            file: "update.md".into(),
            text: "Public update".into(),
            by_concierge: false,
            answers: None,
        };
        let unsure = Event::Posted {
            id: "u".into(),
            at: 3,
            file: "send-unconfirmed-i.md".into(),
            text: "Yoke couldn't confirm that AP got this message.".into(),
            by_concierge: false,
            answers: None,
        };
        let frames = h.broadcast(&[private, answer, unsure, human]);
        assert_eq!(frames.len(), 1);
        let (_, bytes) = h
            .key
            .open(
                Sender::Host,
                "event",
                "r1",
                frames[0].body.as_deref().unwrap(),
            )
            .unwrap();
        assert!(
            matches!(serde_json::from_slice::<Event>(&bytes).unwrap(), Event::Posted { text, .. } if text == "Public update")
        );
    }

    #[test]
    fn new_thread_events_and_changed_snapshots_are_broadcast_sealed() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        sous.send("first", None, &Author::default(), None).unwrap();
        *sous.events.borrow_mut() = vec![sous
            .send("secret plan", None, &Author::default(), None)
            .unwrap()];
        *sous.beads.borrow_mut() = serde_json::json!([{"id": "b-1"}]);
        let out = h.tick(&sous, true);
        assert_eq!(
            out.iter().map(|f| f.kind.as_str()).collect::<Vec<_>>(),
            vec!["event", "beads", "agents"]
        );
        assert!(out
            .iter()
            .all(|f| !f.body.as_deref().unwrap().contains("secret")));
        let (_, plain) = h
            .key
            .open(Sender::Host, "event", "r1", out[0].body.as_deref().unwrap())
            .unwrap();
        assert!(
            matches!(serde_json::from_slice::<Event>(&plain).unwrap(), Event::Sent { text, .. } if text == "secret plan")
        );
        // Nothing new: nothing sent. A new event and changed beads: just those.
        assert!(h.tick(&sous, true).is_empty());
        sous.events.borrow_mut().push(Event::Reply {
            id: "T1".into(),
            at: 1,
            file: "T1.md".into(),
            seq: None,
            from: Some("Fern".into()),
            is_final: true,
            text: "done".into(),
        });
        *sous.beads.borrow_mut() = serde_json::json!([{"id": "b-1"}, {"id": "b-2"}]);
        let out = h.tick(&sous, true);
        assert_eq!(
            out.iter().map(|f| f.kind.as_str()).collect::<Vec<_>>(),
            vec!["event", "beads"]
        );
        let (_, plain) = h
            .key
            .open(Sender::Host, "event", "r1", out[0].body.as_deref().unwrap())
            .unwrap();
        assert!(matches!(
            serde_json::from_slice::<Event>(&plain).unwrap(),
            Event::Reply { id, from: Some(helper), is_final: true, .. }
                if id == "T1" && helper == "Fern"
        ));
    }

    /// A room whose admitted guest Sam can see bead b-1.
    fn with_board(dir: &Path, sous: &FakeSous) -> HostRoom {
        let mut h = admitted(dir, sous);
        *sous.beads.borrow_mut() = serde_json::json!([{"id": "b-1"}]);
        h.tick(sous, true);
        h
    }

    fn ask(h: &HostRoom, seq: u64, id: &str, bead: &str) -> Frame {
        send(
            h,
            seq,
            "m1",
            id,
            serde_json::json!({"text": "Send the canvas on it to agents", "canvas": {"bead": bead, "canvas": "c1"}}),
        )
    }

    #[test]
    fn a_guests_canvas_send_waits_for_the_window_then_is_ticketed_once_as_the_guest() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = with_board(d.path(), &sous);
        let woke = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let w = woke.clone();
        h.set_canvas_notify(std::sync::Arc::new(move || {
            w.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }));
        assert!(h
            .on_frame(ask(&h, 1, "a1", "b-1"), &sous, &sam())
            .is_empty());
        assert_eq!(woke.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert!(
            sous.sent.borrow().is_empty(),
            "nothing is ticketed before the snapshot"
        );
        // The relay replaying it adds nothing.
        assert!(h
            .on_frame(ask(&h, 2, "a1", "b-1"), &sous, &sam())
            .is_empty());
        let take = h.take_canvas();
        assert_eq!(
            take.asks,
            [CanvasAsk {
                member: "m1".into(),
                name: "Sam".into(),
                id: "a1".into(),
                bead: "b-1".into(),
                canvas: "c1".into(),
                drew: None
            }]
        );
        assert!(h.take_canvas().asks.is_empty(), "offered once");
        let (out, r) = h.canvas_answered(
            "m1",
            "a1",
            Ok((".yoke/canvas/b-1/sends/S-c1".into(), true)),
            &sous,
        );
        r.unwrap();
        assert!(matches!(&acks(&h, &out)[..], [Ack::Sent { .. }]));
        let sent = sous.sent.borrow();
        assert_eq!(sent.len(), 1);
        assert_eq!(
            sent[0].0,
            "b-1: work from the canvas at .yoke/canvas/b-1/sends/S-c1/ (brief.md first, canvas.png for layout). It's a snapshot: read it, not the live canvas."
        );
        assert_eq!((sent[0].1.id.as_str(), sent[0].1.role), ("m1", Role::Guest));
        drop(sent);
        assert!(h
            .canvas_answered("m1", "a1", Ok(("x".into(), false)), &sous)
            .1
            .is_err());
        assert_eq!(sous.sent.borrow().len(), 1, "never ticketed twice");
        // Asked again after it was answered: the same ack, nothing new.
        let again = h.on_frame(ask(&h, 3, "a1", "b-1"), &sous, &sam());
        assert!(matches!(&acks(&h, &again)[..], [Ack::Sent { .. }]));
    }

    #[test]
    fn a_canvas_send_in_a_project_without_agents_is_refused_and_never_ticketed() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = with_board(d.path(), &sous);
        // One held for the host while the project still had agents.
        h.room.auto_approve = false;
        h.on_frame(ask(&h, 1, "a1", "b-1"), &sous, &sam());
        assert_eq!(h.room.held.len(), 1);
        sous.agentless_for.set(usize::MAX);
        let out = h.on_frame(ask(&h, 2, "a2", "b-1"), &sous, &sam());
        assert!(
            matches!(&acks(&h, &out)[..], [Ack::Refused { error }] if error == "This project has no agents yet.")
        );
        // No rule lets the held one through, and the host's Approve says why it can't go.
        h.release_passing(&sous);
        assert_eq!(h.room.held.len(), 1);
        assert!(h.approve("m1", "a1", &sous).1.is_err());
        assert!(h.take_canvas().asks.is_empty());
        assert!(
            sous.sent.borrow().is_empty()
                && sous.to_people.borrow().is_empty()
                && sous.agentless_posts.borrow().is_empty()
        );
    }

    #[test]
    fn a_canvas_send_naming_a_bead_outside_the_project_is_refused() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = with_board(d.path(), &sous);
        for (seq, id, bead) in [(1, "a1", "b-9"), (2, "a2", "../b-1"), (3, "a3", "")] {
            let out = h.on_frame(ask(&h, seq, id, bead), &sous, &sam());
            assert!(
                matches!(&acks(&h, &out)[..], [Ack::Refused { error }] if error.contains("isn't on this project's board")),
                "{bead}"
            );
        }
        assert!(h.take_canvas().asks.is_empty());
        assert!(sous.sent.borrow().is_empty());
        // Unknown fields in the canvas are refused like any other.
        let odd = send(
            &h,
            4,
            "m1",
            "a4",
            serde_json::json!({"text": "t", "canvas": {"bead": "b-1", "canvas": "c1", "path": "/etc"}}),
        );
        let out = h.on_frame(odd, &sous, &sam());
        assert!(matches!(&acks(&h, &out)[..], [Ack::Refused { .. }]));
    }

    #[test]
    fn hold_keeps_a_canvas_send_until_approved_and_a_failed_snapshot_says_why() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = with_board(d.path(), &sous);
        h.room.auto_approve = false;
        let out = h.on_frame(ask(&h, 1, "a1", "b-1"), &sous, &sam());
        assert!(matches!(&acks(&h, &out)[..], [Ack::Held { error: None }]));
        assert!(
            h.take_canvas().asks.is_empty(),
            "nothing reaches the window while held"
        );
        let (frames, r) = h.approve("m1", "a1", &sous);
        r.unwrap();
        assert!(frames.is_empty());
        assert_eq!(h.take_canvas().asks.len(), 1);
        let (out, r) = h.canvas_answered("m1", "a1", Err("there's nothing on it".into()), &sous);
        assert!(r.is_err());
        assert!(
            matches!(&acks(&h, &out)[..], [Ack::Refused { error }] if error == "there's nothing on it")
        );
        assert!(sous.sent.borrow().is_empty());
    }

    #[test]
    fn a_canvas_the_window_answers_after_the_move_is_refused_and_the_host_told() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = with_board(d.path(), &sous);
        assert!(h
            .on_frame(ask(&h, 1, "a1", "b-1"), &sous, &sam())
            .is_empty());
        assert_eq!(h.take_canvas().asks.len(), 1);
        sous.moved.set(true);
        let (out, r) = h.canvas_answered("m1", "a1", Ok(("sends/S-1".into(), false)), &sous);
        assert!(matches!(&acks(&h, &out)[..], [Ack::Refused { error }] if error == CHAT_MOVED));
        assert!(sous.sent.borrow().is_empty());
        let told = r.unwrap_err();
        assert!(told.contains("the Concierge wasn't told"), "{told}");
        assert!(told.contains("moved to its server"), "{told}");
    }

    #[test]
    fn a_canvas_send_the_window_never_answered_is_offered_again_after_a_while() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = with_board(d.path(), &sous);
        h.on_frame(ask(&h, 1, "a1", "b-1"), &sous, &sam());
        let t0 = std::time::Instant::now();
        assert_eq!(h.take_canvas_at(t0).asks.len(), 1);
        assert!(h.take_canvas_at(t0 + OFFER_AGAIN / 2).asks.is_empty());
        assert_eq!(h.take_canvas_at(t0 + OFFER_AGAIN).asks.len(), 1);
        h.canvas_answered("m1", "a1", Err("no".into()), &sous)
            .1
            .unwrap_err();
        assert!(h.take_canvas_at(t0 + OFFER_AGAIN * 3).asks.is_empty());
    }

    #[test]
    fn a_canvas_ticket_that_fails_after_the_snapshot_says_where_it_was_saved() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = with_board(d.path(), &sous);
        h.on_frame(ask(&h, 1, "a1", "b-1"), &sous, &sam());
        *sous.fail.borrow_mut() = Some("kitchen is down".into());
        let (out, r) = h.canvas_answered("m1", "a1", Ok(("snap/dir".into(), false)), &sous);
        assert!(matches!(&acks(&h, &out)[..], [Ack::Failed { .. }]));
        let e = r.unwrap_err();
        assert!(
            e.contains("saved in snap/dir/") && e.contains("kitchen is down"),
            "{e}"
        );
        assert!(
            h.take_canvas().asks.is_empty(),
            "answered: not offered again"
        );
    }

    /// Sam's canvas on the way to the Concierge, with the host's window still to answer: approved
    /// from Hold, or let through at once. It took the last of the day's two places.
    fn canvas_at_the_limit(dir: &Path, sous: &FakeSous, hold: bool) -> HostRoom {
        let mut h = with_board(dir, sous);
        limit_of(dir, 2, 0);
        assert!(!is_full(&take_one(dir, "2026-12-20")));
        h.room.auto_approve = !hold;
        h.on_frame(ask(&h, 1, "a1", "b-1"), sous, &sam());
        if hold {
            h.approve("m1", "a1", sous).1.unwrap();
        }
        assert_eq!(h.take_canvas().asks.len(), 1);
        assert_eq!(places_left(dir), 0);
        h
    }

    /// One more request from a Collaborator, as Sam is, to the Concierge on `day`.
    fn take_one(dir: &Path, day: &str) -> crate::request_cap::Take {
        crate::request_cap::take(dir, "P", "sous", RoomRole::Collaborator, day).unwrap()
    }

    fn is_full(take: &crate::request_cap::Take) -> bool {
        matches!(take, crate::request_cap::Take::Full { .. })
    }

    /// How many of the Concierge's places for the day are left, by taking them.
    fn places_left(dir: &Path) -> usize {
        let day = "2026-12-20";
        (0..9).take_while(|_| !is_full(&take_one(dir, day))).count()
    }

    #[test]
    fn a_canvas_send_that_never_went_gives_back_its_place_in_the_day() {
        type Stop = fn(&mut HostRoom, &FakeSous);
        let cases: [(&str, Stop); 3] = [
            ("no snapshot", |_, _| {}),
            ("a Viewer now", |h, _| {
                h.room.members[0].role = RoomRole::Viewer
            }),
            ("moved", |_, sous| sous.moved.set(true)),
        ];
        for (name, stop) in cases {
            for (hold, restart) in [(false, false), (true, false), (false, true), (true, true)] {
                let d = tempfile::tempdir().unwrap();
                let sous = FakeSous::default();
                let mut h = canvas_at_the_limit(d.path(), &sous, hold);
                if restart {
                    h = HostRoom::load(d.path(), "P").unwrap().unwrap();
                }
                stop(&mut h, &sous);
                let answer = match name {
                    "no snapshot" => Err("nothing on it".into()),
                    _ => Ok(("sends/S-1".into(), false)),
                };
                let (out, _) = h.canvas_answered("m1", "a1", answer, &sous);
                assert!(matches!(&acks(&h, &out)[..], [Ack::Refused { .. }]));
                assert!(sous.sent.borrow().is_empty());
                assert_eq!(
                    places_left(d.path()),
                    1,
                    "{name}, hold {hold}, restart {restart}: nothing went, so its place is back"
                );
            }
        }
    }

    #[test]
    fn a_canvas_send_that_went_or_may_have_stays_counted() {
        for fail in [None, Some("kitchen is down".to_string())] {
            let d = tempfile::tempdir().unwrap();
            let sous = FakeSous::default();
            let mut h = canvas_at_the_limit(d.path(), &sous, false);
            *sous.fail.borrow_mut() = fail.clone();
            let (out, _) = h.canvas_answered("m1", "a1", Ok(("s".into(), false)), &sous);
            match &acks(&h, &out)[..] {
                [Ack::Sent { .. }] => assert!(fail.is_none()),
                [Ack::Failed { .. }] => assert!(fail.is_some()),
                other => panic!("{other:?}"),
            }
            assert_eq!(places_left(d.path()), 0, "{fail:?}");
        }
    }

    #[test]
    fn a_canvas_send_gives_back_only_what_it_took_itself() {
        // Counted one day and answered the next, when someone else has taken a place.
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = canvas_at_the_limit(d.path(), &sous, false);
        let next = "2026-12-21";
        *sous.day.borrow_mut() = Some(next.into());
        for _ in 0..2 {
            take_one(d.path(), next);
        }
        h.canvas_answered("m1", "a1", Err("no".into()), &sous)
            .1
            .unwrap_err();
        assert!(crate::request_cap::full(
            d.path(),
            "P",
            "sous",
            RoomRole::Collaborator,
            next
        ));

        // Sent with no limit set, so never counted, and answered once there is one.
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = with_board(d.path(), &sous);
        h.on_frame(ask(&h, 1, "a1", "b-1"), &sous, &sam());
        limit_of(d.path(), 1, 0);
        take_one(d.path(), "2026-12-20");
        h.canvas_answered("m1", "a1", Err("no".into()), &sous)
            .1
            .unwrap_err();
        assert_eq!(places_left(d.path()), 0);
    }

    #[test]
    fn a_canvas_send_gives_its_place_back_to_the_role_it_was_counted_for() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = with_board(d.path(), &sous);
        let limit = crate::request_cap::Limit {
            collaborators: Some(1),
            ..Default::default()
        };
        crate::request_cap::set(d.path(), "P", limit, "Dan", 0).unwrap();
        h.on_frame(ask(&h, 1, "a1", "b-1"), &sous, &sam());
        assert_eq!(h.take_canvas().asks.len(), 1);
        assert_eq!(places_left(d.path()), 0);
        // Counted as a Collaborator's, and its sender is a Lead by the time it fails.
        h.room.members[0].role = RoomRole::Lead;
        h.canvas_answered("m1", "a1", Err("no".into()), &sous)
            .1
            .unwrap_err();
        assert_eq!(places_left(d.path()), 1);
    }

    #[test]
    fn a_canvas_send_isnt_given_back_to_a_role_limit_set_since() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = with_board(d.path(), &sous);
        limit_of(d.path(), 9, 0);
        h.on_frame(ask(&h, 1, "a1", "b-1"), &sous, &sam());
        assert_eq!(h.take_canvas().asks.len(), 1);
        // While it waits, Collaborators get a limit of their own, and someone else takes it.
        let limit = crate::request_cap::Limit {
            per_day: Some(9),
            collaborators: Some(1),
            ..Default::default()
        };
        crate::request_cap::set(d.path(), "P", limit, "Dan", 1).unwrap();
        assert_eq!(places_left(d.path()), 1);
        h.canvas_answered("m1", "a1", Err("no".into()), &sous)
            .1
            .unwrap_err();
        assert_eq!(places_left(d.path()), 0);
    }

    /// Yoke quit while sending Sam's canvas, with it in the thread (`saved`) or before it was,
    /// and opened again.
    fn canvas_quit_sending(dir: &Path, sous: &FakeSous, saved: bool) -> HostRoom {
        let mut h = canvas_at_the_limit(dir, sous, false);
        sous.quits.set(Some(saved));
        let answer = Ok(("s".into(), false));
        quits_in(|| h.canvas_answered("m1", "a1", answer, sous));
        HostRoom::load(dir, "P").unwrap().unwrap()
    }

    #[test]
    fn a_canvas_send_yoke_quit_while_sending_goes_once_and_counts_only_if_it_went() {
        // Whether the thread had it before Yoke quit, whether it couldn't go after, whether the
        // window has a snapshot if asked again, and whether it went.
        let cases = [
            (true, false, true, true),
            (true, true, true, false),
            (false, false, true, true),
            (false, false, false, false),
        ];
        for (resent, (saved, refused, snapshot, went)) in [true, false]
            .into_iter()
            .flat_map(|r| cases.map(|c| (r, c)))
        {
            let case =
                format!("resent {resent}, saved {saved}, refused {refused}, snapshot {snapshot}");
            let d = tempfile::tempdir().unwrap();
            let sous = FakeSous::default();
            let mut h = canvas_quit_sending(d.path(), &sous, saved);
            sous.refused.set(refused);
            let woken = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let wake = std::sync::Arc::clone(&woken);
            h.on_canvas = Some(std::sync::Arc::new(move || {
                wake.store(true, std::sync::atomic::Ordering::Relaxed)
            }));
            // Its sender's Yoke sends it again before this one has read the tasks, or the window
            // comes first. Only one that isn't in the thread is asked of the window again.
            let mut out = Vec::new();
            if resent {
                out = h.on_frame(ask(&h, 2, "a1", "b-1"), &sous, &sam());
                assert_eq!(
                    (out.len(), woken.load(std::sync::atomic::Ordering::Relaxed)),
                    (usize::from(saved), !saved),
                    "{case}"
                );
            }
            let (take, settled) = h.offer_canvas(&sous);
            out.extend(settled);
            assert_eq!(
                (out.len(), take.asks.len()),
                if saved { (1, 0) } else { (0, 1) },
                "{case}"
            );
            if !saved {
                let answer = match snapshot {
                    true => Ok(("s".into(), false)),
                    false => Err("no".into()),
                };
                out = h.canvas_answered("m1", "a1", answer, &sous).0;
            }
            match &acks(&h, &out)[..] {
                [Ack::Sent { .. }] => assert!(went, "{case}"),
                [Ack::Refused { .. }] => assert!(!went, "{case}"),
                other => panic!("{case}: {other:?}"),
            }
            let sent = usize::from(went || refused);
            assert_eq!(sous.sent.borrow().len(), sent, "{case}");
            assert_eq!(places_left(d.path()), usize::from(!went), "{case}");
            let saved = HostRoom::load(d.path(), "P").unwrap().unwrap().room;
            assert!(saved.asking.is_empty() && saved.going.is_empty(), "{case}");
        }
    }

    #[test]
    fn a_canvas_send_sent_again_wakes_the_window_though_another_is_settled() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = canvas_quit_sending(d.path(), &sous, true);
        h.room.asking.push(Held {
            id: "a2".into(),
            ..h.room.asking[0].clone()
        });
        let wakes = std::sync::Arc::new(AtomicUsize::new(0));
        let n = std::sync::Arc::clone(&wakes);
        h.on_canvas = Some(std::sync::Arc::new(move || {
            n.fetch_add(1, Ordering::Relaxed);
        }));
        let out = h.on_frame(ask(&h, 2, "a2", "b-1"), &sous, &sam());
        assert!(matches!(&acks(&h, &out)[..], [Ack::Sent { .. }]));
        assert_eq!(wakes.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn a_canvas_send_that_may_have_gone_as_yoke_quit_stays_counted_without_its_sender() {
        type Drop = fn(&mut HostRoom);
        let ways: [Drop; 2] = [|h| h.revoke("m1", &sam()).unwrap(), |h| h.close().unwrap()];
        for drop in ways {
            let d = tempfile::tempdir().unwrap();
            let sous = FakeSous::default();
            let mut h = canvas_quit_sending(d.path(), &sous, true);
            drop(&mut h);
            assert!(h.room.asking.is_empty());
            assert_eq!(places_left(d.path()), 0);
        }
    }

    #[test]
    fn a_canvas_send_answered_while_its_room_moves_gives_back_its_place_once() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = canvas_at_the_limit(d.path(), &sous, false);
        // Another, which the window hasn't answered, moves with the room.
        h.room.asking.push(Held {
            id: "a2".into(),
            ..h.room.asking[0].clone()
        });
        h.canvas_answered("m1", "a1", Err("no".into()), &sous)
            .1
            .unwrap_err();
        assert_eq!(places_left(d.path()), 1);
        let moved = h.retire_into("https://new.example", "r2", "org_1", "host", 0);
        let h = HostRoom::new(d.path(), moved).unwrap();
        let waiting: Vec<_> = h.room.asking.iter().map(|a| a.id.as_str()).collect();
        assert_eq!(waiting, ["a2"]);
        assert!(h.room.asking[0].spent.is_some());
    }

    #[test]
    fn a_canvas_send_dropped_with_its_sender_gives_back_its_place_in_the_day() {
        type Drop = fn(&mut HostRoom);
        let ways: [(&str, Drop); 2] = [
            ("removed", |h| h.revoke("m1", &sam()).unwrap()),
            ("left", |h| {
                h.drop_member("m1");
                h.persist();
            }),
        ];
        for (name, drop) in ways {
            let d = tempfile::tempdir().unwrap();
            let sous = FakeSous::default();
            let mut h = canvas_at_the_limit(d.path(), &sous, false);
            // Someone else's, still with the window, stays there.
            h.room.asking.push(Held {
                member: "m2".into(),
                ..h.room.asking[0].clone()
            });
            drop(&mut h);
            let left: Vec<_> = h.room.asking.iter().map(|a| a.member.as_str()).collect();
            assert_eq!(left, ["m2"], "{name}");
            // Sam's place alone.
            assert_eq!(places_left(d.path()), 1, "{name}");
        }
    }

    #[test]
    fn a_canvas_send_gives_back_its_place_only_once_the_room_is_saved_without_it() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = canvas_at_the_limit(d.path(), &sous, false);
        // A folder where the room's file goes: it can't be saved.
        let (file, aside) = (path(d.path(), "P"), d.path().join("aside"));
        std::fs::rename(&file, &aside).unwrap();
        std::fs::create_dir(&file).unwrap();
        h.canvas_answered("m1", "a1", Err("no".into()), &sous)
            .1
            .unwrap_err();
        assert!(crate::request_cap::full(
            d.path(),
            "P",
            "sous",
            RoomRole::Collaborator,
            "2026-12-20"
        ));
        std::fs::remove_dir(&file).unwrap();
        h.persist();
        h.persist();
        assert_eq!(places_left(d.path()), 1);
    }

    #[test]
    fn a_canvas_send_waiting_for_the_window_survives_a_restart_and_goes_with_a_removed_guest() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = with_board(d.path(), &sous);
        h.on_frame(ask(&h, 1, "a1", "b-1"), &sous, &sam());
        assert_eq!(h.take_canvas().asks.len(), 1);
        let room = h.room.clone();
        let mut again = HostRoom::open(d.path(), room).unwrap();
        assert_eq!(
            again.take_canvas().asks.len(),
            1,
            "offered again after a restart"
        );
        again.revoke("m1", &sam()).unwrap();
        assert!(again.asked("m1", "a1").is_err());
    }

    #[test]
    fn the_saved_room_is_private_to_the_user() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        host_room(d.path());
        let mode = std::fs::metadata(path(d.path(), "P"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    /// A relay that makes secret links `l0`, `l1`, ... and holds the ones in `held`. A length
    /// runs from its clock, `now`.
    #[derive(Default)]
    pub(crate) struct FakeLinks {
        made: RefCell<u32>,
        held: RefCell<Vec<RelayInvite>>,
        dropped: RefCell<Vec<String>>,
        people: RefCell<Vec<Joiner>>,
        pub(crate) now: RefCell<u64>,
        /// Set: it can't make a link that stops at a set time, as a relay from before `until`.
        pub(crate) no_until: std::cell::Cell<bool>,
        /// Each `set_lasts` asked: the link and its length.
        lasted: RefCell<Vec<(String, Option<u64>)>>,
    }

    impl FakeLinks {
        fn make(&self, role: RoomRole, expires: Option<u64>) -> NewLink {
            let n = *self.made.borrow();
            *self.made.borrow_mut() += 1;
            self.held.borrow_mut().push(RelayInvite {
                id: format!("l{n}"),
                joined: 0,
                role,
                created: Some(100 + u64::from(n)),
                reusable: true,
                expires,
                used: false,
            });
            (
                format!("l{n}"),
                format!("secret{n}"),
                100 + u64::from(n),
                expires,
            )
        }
    }

    impl Links for FakeLinks {
        fn create_link(&self, role: RoomRole, lasts: Option<u64>) -> Result<NewLink, String> {
            Ok(self.make(role, lasts.map(|ms| *self.now.borrow() + ms)))
        }
        fn create_link_until(&self, role: RoomRole, end: u64) -> Result<Option<NewLink>, String> {
            if self.no_until.get() {
                return Err("no until".into());
            }
            Ok((end > *self.now.borrow()).then(|| self.make(role, Some(end))))
        }
        fn set_lasts(&self, id: &str, lasts: Option<u64>) -> Result<Option<u64>, String> {
            let expires = lasts.map(|ms| *self.now.borrow() + ms);
            let mut held = self.held.borrow_mut();
            let i = held.iter_mut().find(|i| i.id == id).ok_or("no_invite")?;
            if !i.reusable {
                return Err("not_reusable".into());
            }
            i.expires = expires;
            self.lasted.borrow_mut().push((id.into(), lasts));
            Ok(expires)
        }
        fn invites(&self) -> Result<InviteList, String> {
            Ok(InviteList {
                invites: self.held.borrow().clone(),
                people: self.people.borrow().clone(),
            })
        }
    }

    const MINUTE: u64 = 60_000;
    const DAY: u64 = 86_400_000;

    #[test]
    fn a_link_that_ran_out_is_never_handed_out_again_and_shows_as_expired() {
        let d = tempfile::tempdir().unwrap();
        let relay = FakeLinks::default();
        let mut h = host_room(d.path());
        let (first, made) = h
            .link_lasting(RoomRole::Viewer, Some(MINUTE), &relay, 0)
            .unwrap();
        assert!(made);
        assert_eq!(first.expires, Some(MINUTE));
        assert_eq!(h.room.links[0].lasts, Some(MINUTE));
        // While it lasts, the same link, whatever length is asked for now.
        let (again, made) = h
            .link_lasting(RoomRole::Viewer, Some(DAY), &relay, MINUTE - 1)
            .unwrap();
        assert_eq!((again.id.as_str(), made), ("l0", false));
        // Once it ran out, a new one, and the cards show only that.
        *relay.now.borrow_mut() = MINUTE;
        let (next, made) = h
            .link_lasting(RoomRole::Viewer, None, &relay, MINUTE)
            .unwrap();
        assert_eq!((next.id.as_str(), made, next.expires), ("l1", true, None));
        let seen = h.sharing(&relay, MINUTE).unwrap();
        assert_eq!(
            seen.links.iter().map(|l| l.id.as_str()).collect::<Vec<_>>(),
            ["l1"]
        );
        let old = seen.history.iter().find(|v| v.id == "l0").unwrap();
        assert_eq!(
            (old.status, old.expires),
            (InviteStatus::Expired, Some(MINUTE))
        );
        let live = seen.history.iter().find(|v| v.id == "l1").unwrap();
        assert_eq!((live.status, live.expires), (InviteStatus::Active, None));
    }

    #[test]
    fn a_length_the_relay_doesnt_take_makes_no_link() {
        let d = tempfile::tempdir().unwrap();
        let relay = FakeLinks::default();
        let mut h = host_room(d.path());
        let refused = h.link_lasting(RoomRole::Viewer, Some(5), &relay, 0);
        assert_eq!(refused.unwrap_err(), BAD_LASTS);
        assert!(h.room.links.is_empty() && relay.held.borrow().is_empty());
        for ms in LINK_LASTS {
            assert_eq!(link_lasts(Some(ms)), Ok(Some(ms)));
        }
        assert_eq!(link_lasts(None), Ok(None));
    }

    #[test]
    fn a_links_length_changes_and_a_run_out_one_renews_unless_its_role_has_a_newer_one() {
        let d = tempfile::tempdir().unwrap();
        let relay = FakeLinks::default();
        let mut h = host_room(d.path());
        h.link_lasting(RoomRole::Viewer, Some(MINUTE), &relay, 0)
            .unwrap();
        // Run out, then renewed for a day: the card shows it again.
        *relay.now.borrow_mut() = 2 * MINUTE;
        let (was, expires) = h
            .set_link_lasts("l0", Some(DAY), &relay, 2 * MINUTE)
            .unwrap();
        assert_eq!((was.lasts, expires), (Some(MINUTE), Some(2 * MINUTE + DAY)));
        assert_eq!(
            (h.room.links[0].expires, h.room.links[0].lasts),
            (expires, Some(DAY))
        );
        assert_eq!(h.sharing(&relay, 2 * MINUTE).unwrap().links[0].id, "l0");
        // Kept until revoked, and that stays across a reload.
        h.set_link_lasts("l0", None, &relay, 2 * MINUTE).unwrap();
        let kept = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert_eq!(
            (kept.room.links[0].expires, kept.room.links[0].lasts),
            (None, None)
        );
        // A Collaborator link that ran out after a newer one was made can't be renewed beside it.
        h.link_lasting(RoomRole::Collaborator, Some(MINUTE), &relay, 2 * MINUTE)
            .unwrap();
        let later = 4 * MINUTE;
        h.link_lasting(RoomRole::Collaborator, None, &relay, later)
            .unwrap();
        let asked = relay.lasted.borrow().len();
        assert!(h.set_link_lasts("l1", Some(DAY), &relay, later).is_err());
        assert!(h.set_link_lasts("gone", Some(DAY), &relay, later).is_err());
        let bad = h.set_link_lasts("l2", Some(7), &relay, later).err();
        assert_eq!(bad.as_deref(), Some(BAD_LASTS));
        assert_eq!(
            relay.lasted.borrow().len(),
            asked,
            "none of those reached the relay"
        );
    }

    fn single_use(id: &str, created: u64, expires: u64, used: bool) -> RelayInvite {
        RelayInvite {
            id: id.into(),
            joined: 0,
            role: RoomRole::Viewer,
            created: Some(created),
            reusable: false,
            expires: Some(expires),
            used,
        }
    }

    #[test]
    fn the_invite_history_says_who_made_each_its_state_and_who_joined_through_it() {
        let d = tempfile::tempdir().unwrap();
        let relay = FakeLinks::default();
        let mut h = host_room(d.path());
        h.joined("user_ana", "Ana", None, RoomRole::Owner);
        // Ana, an Owner, makes the Viewer link and later revokes it; the host makes Collaborator's.
        h.link_by(
            RoomRole::Viewer,
            None,
            &relay,
            Maker::Owner("user_ana".into()),
            Some(RoomRole::Owner),
            0,
        )
        .unwrap();
        h.link(RoomRole::Collaborator, &relay).unwrap();
        h.keyless_invite("once", "s");
        relay.held.borrow_mut().extend([
            single_use("once", 50, 1_000, true),
            single_use("stale", 40, 500, false),
            single_use("fresh", 300, 9_000, false),
        ]);
        *relay.people.borrow_mut() = vec![
            Joiner {
                id: "user_bo".into(),
                invite: "l0".into(),
            },
            Joiner {
                id: "user_ana".into(),
                invite: "once".into(),
            },
            Joiner {
                id: "user_cy".into(),
                invite: "l1".into(),
            },
        ];
        h.revoke_link_by("l0", &relay, Maker::Owner("user_ana".into()))
            .unwrap();
        let got = h.sharing(&relay, 600).unwrap().history;
        let row = |id: &str| got.iter().find(|v| v.id == id).unwrap().clone();
        assert_eq!(
            got.iter().map(|v| v.id.as_str()).collect::<Vec<_>>(),
            ["fresh", "l1", "l0", "once", "stale"],
            "newest first"
        );
        let ana = Some(Maker::Owner("user_ana".into()));
        let revoked = row("l0");
        assert_eq!(
            (revoked.status, &revoked.by, &revoked.revoked_by),
            (InviteStatus::Revoked, &ana, &ana)
        );
        assert!(revoked.revoked.is_some());
        assert_eq!(revoked.people, ["user_bo"], "the window names them");
        let host_link = row("l1");
        assert_eq!(
            (host_link.status, host_link.by, host_link.people),
            (
                InviteStatus::Active,
                Some(Maker::Host),
                vec!["user_cy".to_string()]
            )
        );
        assert_eq!(
            (row("once").status, row("once").by),
            (InviteStatus::Used, Some(Maker::Host))
        );
        assert_eq!(row("stale").status, InviteStatus::Expired);
        assert_eq!(row("fresh").status, InviteStatus::Active);
        // Not recorded here (made before makers were kept): no claim about who made it.
        assert_eq!(row("fresh").by, None);
        // Kept with the room, so the history survives a restart.
        let saved = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert_eq!(saved.room.revoked_links.len(), 1);
        assert_eq!(saved.room.links[0].by, Some(Maker::Host));
    }

    #[test]
    fn the_history_reaches_the_window_in_the_shape_it_reads() {
        let v = InviteView {
            id: "l".into(),
            role: RoomRole::Viewer,
            reusable: true,
            created: Some(1),
            expires: None,
            status: InviteStatus::Revoked,
            revoked: Some(2),
            by: Some(Maker::Host),
            revoked_by: Some(Maker::Owner("user_ana".into())),
            people: vec!["user_bo".into()],
        };
        assert_eq!(
            serde_json::to_value(&v).unwrap(),
            serde_json::json!({
                "id": "l", "role": "viewer", "reusable": true, "created": 1, "expires": null,
                "status": "revoked", "revoked": 2, "by": "host",
                "revoked_by": { "owner": "user_ana" }, "people": ["user_bo"],
            })
        );
    }

    #[test]
    fn a_link_saved_before_makers_were_kept_claims_no_maker() {
        let saved = r#"{"id":"l9","role":"viewer","secret":"s","created":1}"#;
        let l: SecretLink = serde_json::from_str(saved).unwrap();
        assert_eq!(l.by, None);
    }

    #[test]
    fn a_single_use_invite_an_owner_made_is_credited_to_them() {
        let d = tempfile::tempdir().unwrap();
        let relay = FakeLinks::default();
        let mut h = host_room(d.path());
        h.joined("user_ana", "Ana", None, RoomRole::Owner);
        h.keyless_invite_by("i1", "s", Maker::Owner("user_ana".into()));
        h.keyless_invite("i2", "s");
        relay.held.borrow_mut().extend([
            single_use("i1", 1, 10, false),
            single_use("i2", 1, 10, false),
        ]);
        let got = h.sharing(&relay, 0).unwrap().history;
        let by = |id: &str| got.iter().find(|v| v.id == id).unwrap().by.clone();
        assert_eq!(
            (by("i1"), by("i2")),
            (Some(Maker::Owner("user_ana".into())), Some(Maker::Host))
        );
        // Once the relay no longer lists it, its maker is forgotten.
        relay.held.borrow_mut().retain(|i| i.id != "i1");
        h.sharing(&relay, 0).unwrap();
        let saved = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert_eq!(saved.room.invited_by.keys().collect::<Vec<_>>(), ["i2"]);
    }

    #[test]
    fn an_emailed_invite_is_forgotten_once_the_relay_no_longer_lists_it() {
        let d = tempfile::tempdir().unwrap();
        let relay = FakeLinks::default();
        let mut h = host_room(d.path());
        h.lets_addressee_in("i1", RoomRole::Viewer);
        h.lets_addressee_in("i2", RoomRole::Viewer);
        relay.held.borrow_mut().push(single_use("i2", 1, 10, false));
        h.sharing(&relay, 0).unwrap();
        assert_eq!(addressed_on_disk(d.path(), "P"), ["i2"]);
    }

    #[test]
    fn a_link_the_relay_dropped_stays_in_the_history_revoked_by_no_one_known() {
        let d = tempfile::tempdir().unwrap();
        let relay = FakeLinks::default();
        let mut h = host_room(d.path());
        h.link_by(
            RoomRole::Viewer,
            None,
            &relay,
            Maker::Owner("user_left".into()),
            Some(RoomRole::Owner),
            0,
        )
        .unwrap();
        relay.held.borrow_mut().clear();
        // One read: the card loses the link in the same answer that lists it as revoked.
        let seen = h.sharing(&relay, 0).unwrap();
        assert!(seen.links.is_empty());
        // Nor is it withdrawn again when the room closes.
        assert!(h.room.invites.is_empty());
        let saved = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert!(saved.room.invites.is_empty());
        let got = seen.history;
        assert_eq!(
            got.iter()
                .map(|v| (v.id.as_str(), v.status, v.revoked_by.clone()))
                .collect::<Vec<_>>(),
            [("l0", InviteStatus::Revoked, None)]
        );
        assert_eq!(got[0].by, Some(Maker::Owner("user_left".into())));
        // This Mac only found it gone: it doesn't know when it went.
        assert_eq!(got[0].revoked, None);
        let again = h.sharing(&relay, 0).unwrap().history;
        assert_eq!(again[0].revoked, None, "still unknown on a later read");
    }

    #[test]
    fn a_revoke_the_relay_says_was_already_done_records_no_time_or_revoker() {
        let d = tempfile::tempdir().unwrap();
        let relay = FakeLinks::default();
        let mut h = host_room(d.path());
        let (l, _) = h
            .link_by(
                RoomRole::Viewer,
                None,
                &relay,
                Maker::Owner("user_ana".into()),
                Some(RoomRole::Owner),
                0,
            )
            .unwrap();
        // Ana's revoke went through on the relay but its answer was lost; the host retries.
        relay.held.borrow_mut().clear();
        h.revoke_link(&l.id, &relay).unwrap();
        let r = &h.room.revoked_links[0];
        assert_eq!((r.revoked, r.revoked_by.clone()), (None, None));
        assert!(h.room.invites.is_empty());
    }

    #[test]
    fn a_link_revoked_twice_keeps_its_first_record() {
        let d = tempfile::tempdir().unwrap();
        let relay = FakeLinks::default();
        let mut h = host_room(d.path());
        let (l, _) = h.link(RoomRole::Viewer, &relay).unwrap();
        let link = h.room.links[0].clone();
        h.revoke_link(&l.id, &relay).unwrap();
        let first = h.room.revoked_links.clone();
        h.keep_revoked(&link, None, None);
        assert_eq!(h.room.revoked_links, first);
    }

    #[test]
    fn an_invite_time_of_zero_reads_as_unknown() {
        let d = tempfile::tempdir().unwrap();
        let relay = FakeLinks::default();
        let mut h = host_room(d.path());
        relay.held.borrow_mut().push(RelayInvite {
            id: "old".into(),
            joined: 0,
            role: RoomRole::Viewer,
            created: Some(0),
            reusable: false,
            expires: Some(10),
            used: false,
        });
        assert_eq!(h.sharing(&relay, 0).unwrap().history[0].created, None);
    }

    #[test]
    fn the_cards_and_the_history_come_from_the_same_read() {
        let d = tempfile::tempdir().unwrap();
        let relay = FakeLinks::default();
        let mut h = host_room(d.path());
        h.link(RoomRole::Viewer, &relay).unwrap();
        relay.held.borrow_mut()[0].joined = 1;
        *relay.people.borrow_mut() = vec![Joiner {
            id: "user_bo".into(),
            invite: "l0".into(),
        }];
        let seen = h.sharing(&relay, 0).unwrap();
        assert_eq!(seen.links[0].joined, Some(1));
        assert_eq!(seen.history[0].people, ["user_bo"]);
    }

    #[test]
    fn revoked_links_are_kept_to_a_bound() {
        let d = tempfile::tempdir().unwrap();
        let relay = FakeLinks::default();
        let mut h = host_room(d.path());
        for _ in 0..REVOKED_KEPT + 3 {
            let (l, _) = h.link(RoomRole::Viewer, &relay).unwrap();
            h.revoke_link(&l.id, &relay).unwrap();
        }
        assert_eq!(h.room.revoked_links.len(), REVOKED_KEPT);
        assert_eq!(h.room.revoked_links[0].id, "l3", "the oldest go first");
    }

    impl Members for FakeLinks {
        fn list(&self) -> Result<Vec<Member>, String> {
            Err("not asked".into())
        }
        fn admit(&self, _: &str) -> Result<(), String> {
            Ok(())
        }
        fn revoke(&self, _: &str) -> Result<bool, String> {
            Ok(true)
        }
        fn drop_invite(&self, id: &str) -> Result<bool, String> {
            self.dropped.borrow_mut().push(id.into());
            let held = self.held.borrow().iter().any(|i| i.id == id);
            self.held.borrow_mut().retain(|i| i.id != id);
            Ok(!held)
        }
        fn invite(&self, _: RoomRole) -> Result<(String, String), String> {
            Err("not asked".into())
        }
        fn links(&self) -> Option<&dyn Links> {
            Some(self)
        }
    }

    #[test]
    fn a_secret_link_is_made_once_per_role_and_shown_again_with_the_room_key() {
        let d = tempfile::tempdir().unwrap();
        let relay = FakeLinks::default();
        let mut h = host_room(d.path());
        let (first, made) = h.link(RoomRole::Viewer, &relay).unwrap();
        assert!(made);
        assert_eq!(
            first.url,
            invite_link_role(secret_link(&h.room, "secret0"), first.role)
        );
        assert_eq!(
            (first.id.as_str(), first.created, first.joined),
            ("l0", 100, Some(0))
        );
        let (again, made) = h.link(RoomRole::Viewer, &relay).unwrap();
        assert!(!made);
        assert_eq!(again.url, first.url);
        // The window tells one handed out again from a new one by this.
        assert_eq!(again.joined, None);
        let (owner, _) = h.link(RoomRole::Owner, &relay).unwrap();
        assert_ne!(owner.url, first.url);
        assert_eq!(*relay.made.borrow(), 2);
        // Kept with the room, and withdrawn when it closes.
        let saved = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert_eq!(saved.room.links.len(), 2);
        assert_eq!(saved.room.invites, ["l0", "l1"]);
    }

    #[test]
    fn secret_links_list_their_joins_and_forget_one_the_relay_no_longer_holds() {
        let d = tempfile::tempdir().unwrap();
        let relay = FakeLinks::default();
        let mut h = host_room(d.path());
        h.link(RoomRole::Viewer, &relay).unwrap();
        h.link(RoomRole::Collaborator, &relay).unwrap();
        relay.held.borrow_mut()[1].joined = 3;
        relay.held.borrow_mut().remove(0);
        let listed = h.links(&relay).unwrap();
        assert_eq!(
            listed
                .iter()
                .map(|l| (l.role, l.joined))
                .collect::<Vec<_>>(),
            [(RoomRole::Collaborator, Some(3))]
        );
        assert_eq!(
            HostRoom::load(d.path(), "P")
                .unwrap()
                .unwrap()
                .room
                .links
                .len(),
            1
        );
    }

    #[test]
    fn revoking_a_secret_link_withdraws_it_and_a_new_one_can_be_made() {
        let d = tempfile::tempdir().unwrap();
        let relay = FakeLinks::default();
        let mut h = host_room(d.path());
        let (l, _) = h.link(RoomRole::Owner, &relay).unwrap();
        assert_eq!(
            h.revoke_link(&l.id, &relay).unwrap().map(|x| x.role),
            Some(RoomRole::Owner)
        );
        assert_eq!(*relay.dropped.borrow(), ["l0"]);
        assert!(h.room.links.is_empty() && h.room.invites.is_empty());
        assert!(h.revoke_link(&l.id, &relay).unwrap().is_none());
        let (fresh, made) = h.link(RoomRole::Owner, &relay).unwrap();
        assert!(made);
        assert_ne!(fresh.url, l.url);
    }

    #[test]
    fn revoking_all_links_closes_every_open_one_and_leaves_the_past_in_the_history() {
        let d = tempfile::tempdir().unwrap();
        let relay = FakeLinks::default();
        let mut h = host_room(d.path());
        for role in [RoomRole::Owner, RoomRole::Collaborator, RoomRole::Viewer] {
            h.link(role, &relay).unwrap();
        }
        // An emailed invite this room made, one only the relay knows, one used, and one this Mac's
        // clock calls expired.
        h.room.invites.push("mailed".into());
        relay.held.borrow_mut().extend([
            single_use("mailed", 1, 500, false),
            single_use("unknown", 1, 500, false),
            single_use("used", 1, 500, true),
            single_use("expired", 1, 50, false),
        ]);
        let (closed, failed) = h.revoke_all_links(&relay, &relay, 100).unwrap();
        assert_eq!(failed, None);
        let mut ids: Vec<_> = closed.iter().map(|v| v.id.as_str()).collect();
        ids.sort_unstable();
        assert_eq!(ids, ["expired", "l0", "l1", "l2", "mailed", "unknown"]);
        let mut left: Vec<_> = relay.held.borrow().iter().map(|i| i.id.clone()).collect();
        left.sort_unstable();
        assert_eq!(left, ["used"], "the relay lets no one in through the rest");
        assert!(h.room.links.is_empty() && h.room.invites.is_empty());
        let history = h.sharing(&relay, 100).unwrap().history;
        assert!(history.iter().all(|v| v.status != InviteStatus::Active));
        let revoked = history.iter().filter(|v| v.status == InviteStatus::Revoked);
        assert_eq!(revoked.count(), 3, "each secret link shows as revoked");
        // Nothing left open: a second press closes nothing.
        let (again, _) = h.revoke_all_links(&relay, &relay, 100).unwrap();
        assert!(again.is_empty());
    }

    #[test]
    fn revoking_all_links_closes_one_that_ran_out_only_by_this_macs_clock() {
        let d = tempfile::tempdir().unwrap();
        let relay = FakeLinks::default();
        let mut h = host_room(d.path());
        h.link_lasting(RoomRole::Viewer, Some(MINUTE), &relay, 0)
            .unwrap();
        // Half a minute on for the relay, which still lets people in; an hour on for this Mac.
        *relay.now.borrow_mut() = MINUTE / 2;
        let here = 60 * MINUTE;
        let seen = h.sharing(&relay, here).unwrap().history;
        assert_eq!(seen[0].status, InviteStatus::Expired);
        let (closed, failed) = h.revoke_all_links(&relay, &relay, here).unwrap();
        assert_eq!((closed.len(), failed), (1, None));
        assert!(relay.held.borrow().is_empty() && h.room.links.is_empty());
    }

    #[test]
    fn someone_the_relay_let_in_through_the_hosts_link_is_admitted_and_their_message_goes() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let relay = FakeLinks::default();
        let mut h = host_room(d.path());
        let (link, _) = h.link(RoomRole::Collaborator, &relay).unwrap();
        let joined = |seq: u64, id: &str, role: &str| {
            serde_json::from_value::<Frame>(serde_json::json!({
                "v": 1, "seq": seq, "from": RELAY, "type": "member", "body": "",
                "member": id, "name": "Ada", "role": role, "admitted": true, "invite": link.id,
            }))
            .unwrap()
        };
        h.on_frame(joined(1, "m1", "collaborator"), &sous, &relay);
        // No live link for Owner: the relay's word alone admits no one.
        h.on_frame(joined(2, "m2", "owner"), &sous, &relay);
        let admitted: Vec<_> = h
            .room
            .members
            .iter()
            .map(|m| (m.id.as_str(), m.admitted))
            .collect();
        assert_eq!(admitted, [("m1", true), ("m2", false)]);
        let out = h.on_frame(
            send(&h, 3, "m1", "c1", serde_json::json!({"text": "hi"})),
            &sous,
            &relay,
        );
        assert_eq!(
            acks(&h, &out),
            [Ack::Sent {
                message: sous.ids.borrow()[0].clone()
            }]
        );
        let out = h.on_frame(
            send(&h, 4, "m2", "c2", serde_json::json!({"text": "hi"})),
            &sous,
            &relay,
        );
        assert_eq!(acks(&h, &out), [Ack::Waiting]);
    }

    /// A room whose id reads in a link, for invites that are opened again.
    pub(crate) fn linked_room(dir: &Path) -> HostRoom {
        let mut h = host_room(dir);
        h.room.room = "0123456789abcdef0123456789abcdef".into();
        h
    }

    /// `member`'s ask for the room key under `token`, as the relay passes it on, and its secret.
    pub(crate) fn key_ask(
        h: &HostRoom,
        seq: u64,
        member: &str,
        token: &str,
    ) -> (crate::keywrap::GuestSecret, Frame) {
        let secret = crate::keywrap::GuestSecret::random();
        let ask = Frame {
            v: 1,
            seq: Some(seq),
            from: Some(member.into()),
            kind: "send".into(),
            body: secret.ask_body(token, &h.room.room, member),
            ..Frame::default()
        };
        (secret, ask)
    }

    /// Whether one of `frames` hands m1 the room key, for `secret` and `token` to open.
    fn hands_key(
        h: &HostRoom,
        frames: &[Frame],
        secret: &crate::keywrap::GuestSecret,
        token: &str,
    ) -> bool {
        frames.iter().any(|f| {
            let body = f.body.as_deref().unwrap_or_default();
            crate::keywrap::unwrap(secret, token, body, &h.room.room, "m1").is_some()
        })
    }

    #[test]
    fn an_ask_in_the_name_of_someone_already_in_waits_for_the_hosts_admit() {
        // The relay has seen the token of a link it emailed, so this ask could be its own.
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let relay = FakeLinks::default();
        let mut h = linked_room(d.path());
        let (link, _) = h.link(RoomRole::Collaborator, &relay).unwrap();
        let by_link = |seq: u64| {
            serde_json::from_value::<Frame>(serde_json::json!({
                "v": 1, "seq": seq, "from": RELAY, "type": "member", "body": "",
                "member": "m1", "name": "Ada", "role": "collaborator", "admitted": true,
                "invite": link.id,
            }))
            .unwrap()
        };
        h.on_frame(by_link(1), &sous, &relay);
        assert!(h.room.members[0].admitted);
        let token = link_token(&mut h);
        let (secret, ask) = key_ask(&h, 2, "m1", &token);
        assert!(h.on_frame(ask.clone(), &sous, &relay).is_empty());
        assert!(!h.room.members[0].admitted, "they wait for Admit again");
        // Nor does the relay's word that they came in by the host's link release the key, then
        // or when the same ask comes again.
        let out = h.on_frame(by_link(3), &sous, &relay);
        assert!(!hands_key(&h, &out, &secret, &token));
        let again = Frame {
            seq: Some(4),
            ..ask
        };
        let out = h.on_frame(again, &sous, &relay);
        assert!(!hands_key(&h, &out, &secret, &token));
    }

    #[test]
    fn someone_invited_again_gets_the_key_for_their_new_ask_once_admitted_again() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = linked_room(d.path());
        let first = link_token(&mut h);
        let (one, ask) = key_ask(&h, 1, "m1", &first);
        h.on_frame(ask, &sous, &sam());
        let (frames, done) = h.admit("m1", &sous, &sam());
        done.unwrap();
        assert!(hands_key(&h, &frames, &one, &first));
        // They left and were invited again, or joined from another Mac: a new link, a new key pair.
        let second = link_token(&mut h);
        let (two, ask) = key_ask(&h, 2, "m1", &second);
        assert!(h.on_frame(ask.clone(), &sous, &sam()).is_empty());
        assert!(!h.room.members[0].admitted);
        let again = Frame {
            seq: Some(3),
            ..ask
        };
        assert!(h.on_frame(again, &sous, &sam()).is_empty());
        let (frames, done) = h.admit("m1", &sous, &sam());
        done.unwrap();
        assert!(hands_key(&h, &frames, &two, &second));
        assert!(!hands_key(&h, &frames, &one, &first));
    }

    #[test]
    fn someone_already_in_who_asks_again_is_marked_until_the_hosts_admit() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = linked_room(d.path());
        let first = link_token(&mut h);
        let (_, ask) = key_ask(&h, 1, "m1", &first);
        h.on_frame(ask, &sous, &sam());
        assert!(
            !h.member("m1").is_some_and(|m| m.asked_again),
            "a first ask is an ordinary join"
        );
        h.admit("m1", &sous, &sam()).1.unwrap();
        let second = link_token(&mut h);
        let (_, ask) = key_ask(&h, 2, "m1", &second);
        h.on_frame(ask, &sous, &sam());
        assert!(h.room.members[0].asked_again);
        let saved = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert!(
            saved.room.members[0].asked_again,
            "kept on the host's record"
        );
        // The relay's own list can't set or clear it.
        let listed: Vec<Member> = serde_json::from_value(serde_json::json!([
            {"id": "m1", "name": "Ada", "role": "collaborator", "admitted": false, "asked_again": false},
            {"id": "m2", "name": "Bo", "role": "collaborator", "admitted": false, "asked_again": true},
        ]))
        .unwrap();
        h.merge_read(listed, h.changes);
        assert!(h.room.members[0].asked_again);
        assert!(!h.member("m2").unwrap().asked_again);
        h.admit("m1", &sous, &sam()).1.unwrap();
        assert!(!h.room.members[0].asked_again, "Admit clears it");
    }

    #[test]
    fn withdrawing_an_invite_tells_whether_someone_had_used_it() {
        let d = tempfile::tempdir().unwrap();
        let relay = FakeLinks::default();
        let mut h = linked_room(d.path());
        link_token(&mut h);
        assert_eq!(h.withdraw("inv-2", &relay), Ok(Some(false)));
        let token = link_token(&mut h);
        let (_, ask) = key_ask(&h, 1, "m1", &token);
        h.on_frame(ask, &FakeSous::default(), &sam());
        assert_eq!(h.withdraw("inv-2", &relay), Ok(Some(true)));
        assert_eq!(h.withdraw("inv-2", &relay), Ok(None), "already withdrawn");
    }

    #[test]
    fn a_waiting_guest_who_leaves_takes_their_ask_for_the_key_along() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = linked_room(d.path());
        let token = link_token(&mut h);
        let (_, ask) = key_ask(&h, 1, "m1", &token);
        h.on_frame(ask, &sous, &sam());
        assert!(h.room.key_asks.contains_key("m1"));
        let left =
            r#"{"v":1,"seq":2,"from":"relay","type":"member","body":"","member":"m1","left":true}"#;
        h.on_frame(relay_frame(left), &sous, &sam());
        let saved = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert!(saved.room.key_asks.is_empty(), "nor is it kept on disk");
    }

    #[test]
    fn a_relay_list_never_admits_anyone_even_through_a_link_role() {
        let d = tempfile::tempdir().unwrap();
        let relay = FakeLinks::default();
        let mut h = host_room(d.path());
        h.link(RoomRole::Viewer, &relay).unwrap();
        h.room.revoked.push("m3".into());
        h.room.recorded.push("m3".into());
        let listed: Vec<Member> = serde_json::from_value(serde_json::json!([
            {"id": "m1", "name": "Ada", "role": "viewer", "admitted": true},
            {"id": "m3", "name": "Cy", "role": "viewer", "admitted": true},
        ]))
        .unwrap();
        h.merge(listed);
        let admitted: Vec<_> = h
            .room
            .members
            .iter()
            .map(|m| (m.id.as_str(), m.admitted))
            .collect();
        assert_eq!(admitted, [("m1", false)]);
    }

    /// A relay with requests to join: who asked, and every change the host's app asked of them.
    #[derive(Default)]
    pub(crate) struct Asking {
        pub members: Vec<Member>,
        pub requests: Vec<JoinRequest>,
        pub marked: RefCell<Vec<(String, JoinStatus)>>,
        pub dropped: RefCell<Vec<String>>,
        pub refuse_marks: bool,
        /// Each name the host's app had it keep for the project.
        pub named: RefCell<Vec<String>>,
        /// Set: it refuses for good to keep a name.
        pub refuse_names: bool,
    }

    impl Members for Asking {
        fn list(&self) -> Result<Vec<Member>, String> {
            Ok(self.members.clone())
        }
        fn admit(&self, _: &str) -> Result<(), String> {
            Ok(())
        }
        fn revoke(&self, _: &str) -> Result<bool, String> {
            Ok(true)
        }
        fn drop_invite(&self, id: &str) -> Result<bool, String> {
            self.dropped.borrow_mut().push(id.into());
            Ok(false)
        }
        fn invite(&self, _: RoomRole) -> Result<(String, String), String> {
            Ok(("req-inv".into(), "req-secret".into()))
        }
        fn join_requests(&self) -> Result<Vec<JoinRequest>, String> {
            Ok(self.requests.clone())
        }
        fn set_join_request(&self, member: &str, status: JoinStatus) -> Result<(), String> {
            if self.refuse_marks {
                return Err("relay error".into());
            }
            self.marked.borrow_mut().push((member.into(), status));
            Ok(())
        }
        fn set_name(&self, name: &str) -> Result<bool, String> {
            if self.refuse_marks {
                return Err("relay error".into());
            }
            self.named.borrow_mut().push(name.into());
            Ok(!self.refuse_names)
        }
    }

    /// The invite `id`, made by Admit on a request to join, is used up by someone else.
    pub(crate) fn use_requester_invite(h: &mut HostRoom, id: &str) {
        assert!(h.room.join_invites.remove(id).is_some());
    }

    pub(crate) fn request(member: &str) -> JoinRequest {
        serde_json::from_value(serde_json::json!({
            "member": member, "name": "Ada", "email": "ada@example.com", "photo": null,
            "share": "0123456789abcdef0123456789abcdef", "status": "open", "created": 5,
            "returning": false,
        }))
        .unwrap()
    }

    fn asking(listed: &[&str]) -> Asking {
        Asking {
            members: listed
                .iter()
                .map(|id| Member {
                    id: (*id).into(),
                    name: "Ada".into(),
                    role: RoomRole::Viewer,
                    ..Default::default()
                })
                .collect(),
            requests: vec![request("m1")],
            ..Default::default()
        }
    }

    /// Admit on m1's request, as the host's app does it: the invite's link.
    fn admit_request(h: &mut HostRoom, relay: &Asking) -> String {
        h.set_requests(relay.join_requests().unwrap(), h.answers());
        let made = h
            .invite_requester("m1", "Proj", relay, || {
                relay.invite(RoomRole::Viewer).map(|(i, s)| (i, s, true))
            })
            .unwrap();
        assert_eq!(made.email, "ada@example.com");
        made.link
    }

    fn request_log(dir: &Path) -> Vec<serde_json::Value> {
        std::fs::read_to_string(dir.join(crate::rooms::REQUEST_LOG))
            .unwrap_or_default()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    #[test]
    fn admit_on_a_request_emails_a_viewer_invite_that_lets_that_person_in_on_their_own_ask() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let relay = asking(&["m1"]);
        let mut h = linked_room(d.path());
        let link = admit_request(&mut h, &relay);
        assert_eq!(
            *relay.marked.borrow(),
            [("m1".to_string(), JoinStatus::Invited)]
        );
        assert_eq!(h.requests()[0].status, JoinStatus::Invited);
        let again = h.invite_requester("m1", "Proj", &relay, || unreachable!("no second invite"));
        assert!(again.is_err());
        let parsed = crate::guest::parse_link(&link, "").unwrap();
        assert!(link.contains("viewer"), "{link}");
        // The app quits and opens again before they use the link.
        let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
        let token = parsed.token.unwrap();
        let (secret, ask) = key_ask(&h, 1, "m1", &token);
        let out = h.on_frame(ask, &sous, &relay);
        assert!(
            h.member("m1").is_some_and(|m| m.admitted),
            "no second press"
        );
        assert!(hands_key(&h, &out, &secret, &token));
        let log = request_log(d.path());
        assert_eq!(log.len(), 1);
        assert_eq!(log[0]["action"], "admitted");
        assert_eq!(log[0]["member"], "m1");
        assert_eq!(log[0]["invite"], "req-inv");
        assert!(log[0]["error"].is_null());
        assert!(!log[0].to_string().contains("ada@"), "never the address");
        let saved = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert!(saved.room.join_invites.is_empty(), "used up");
    }

    #[test]
    fn someone_else_who_uses_a_requesters_invite_waits_for_the_hosts_admit() {
        // Whoever read the emailed link on the way could redeem it first.
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let relay = asking(&["m1", "m2"]);
        let mut h = linked_room(d.path());
        let link = admit_request(&mut h, &relay);
        let token = crate::guest::parse_link(&link, "").unwrap().token.unwrap();
        let (_, ask) = key_ask(&h, 1, "m2", &token);
        assert!(h.on_frame(ask, &sous, &relay).is_empty());
        assert!(!h.member("m2").is_some_and(|m| m.admitted));
        assert!(h.requester_invite("m1").is_none(), "the invite is spent");
        assert!(request_log(d.path()).is_empty());
        // An ordinary invite used by its own guest isn't admitted by itself either.
        let plain = link_token(&mut h);
        let (_, ask) = key_ask(&h, 2, "m1", &plain);
        h.on_frame(ask, &sous, &relay);
        assert!(!h.member("m1").is_some_and(|m| m.admitted));
    }

    /// A relay whose list is `members`, or that can't be read.
    struct Vouching(Option<serde_json::Value>);

    impl Members for Vouching {
        fn list(&self) -> Result<Vec<Member>, String> {
            let list = self.0.clone().ok_or("down")?;
            Ok(serde_json::from_value(list).unwrap())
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
        fn invite(&self, _: RoomRole) -> Result<(String, String), String> {
            unreachable!()
        }
        fn join_requests(&self) -> Result<Vec<JoinRequest>, String> {
            unreachable!()
        }
    }

    /// The relay's list with Ada on it, waiting, and `more` fields.
    fn vouching(more: serde_json::Value) -> Vouching {
        let mut ada = serde_json::json!({"id": "m1", "name": "Ada", "role": "viewer", "admitted": false, "returning": false});
        let fields = ada.as_object_mut().unwrap();
        fields.extend(more.as_object().unwrap().clone());
        Vouching(Some(serde_json::json!([ada])))
    }

    /// An invite the host had emailed to let its address in: its token.
    fn emailed_token(h: &mut HostRoom) -> String {
        let token = link_token(h);
        h.lets_addressee_in("inv-2", RoomRole::Viewer);
        token
    }

    #[test]
    fn an_emailed_invite_lets_its_addresss_owner_in_on_their_own_ask() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let relay = vouching(serde_json::json!({"addressed": "inv-2"}));
        let mut h = linked_room(d.path());
        let token = emailed_token(&mut h);
        // The app quits and opens again before they use the link.
        let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
        let (secret, ask) = key_ask(&h, 1, "m1", &token);
        let out = h.on_frame(ask, &sous, &relay);
        assert!(h.member("m1").is_some_and(|m| m.admitted), "no press");
        assert!(hands_key(&h, &out, &secret, &token));
        let log = request_log(d.path());
        assert_eq!(log.len(), 1);
        assert_eq!(log[0]["action"], "admitted");
        assert_eq!(log[0]["member"], "m1");
        assert_eq!(log[0]["invite"], "inv-2");
        assert_eq!(log[0]["undo"], "Remove them");
        let saved = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert!(saved.room.emailed_invites.is_empty(), "used up");
        assert!(saved.member("m1").is_some_and(|m| m.admitted));
        // A second ask with the spent token, from another key, gets nothing.
        let (other, again) = key_ask(&h, 2, "m1", &token);
        let out = h.on_frame(again, &sous, &relay);
        assert!(!hands_key(&h, &out, &other, &token));
    }

    #[test]
    fn an_emailed_invite_raises_the_role_of_someone_already_in() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = linked_room(d.path());
        h.joined("m1", "Ada", None, RoomRole::Viewer);
        h.admitted_now("m1", &sous).1.unwrap();
        let token = emailed_token(&mut h);
        h.lets_addressee_in("inv-2", RoomRole::Owner);
        let relay = vouching(serde_json::json!({"addressed": "inv-2", "role": "owner"}));
        let (secret, ask) = key_ask(&h, 1, "m1", &token);
        let out = h.on_frame(ask, &sous, &relay);
        let ada = h.member("m1").unwrap();
        assert!(ada.admitted && ada.role == RoomRole::Owner && !ada.asked_again);
        assert!(hands_key(&h, &out, &secret, &token));
    }

    #[test]
    fn anyone_the_relay_doesnt_vouch_for_waits_for_the_hosts_admit() {
        let vouched = serde_json::json!({"addressed": "inv-2"});
        for (case, relay) in [
            (
                "another account",
                vouching(serde_json::json!({"addressed": null})),
            ),
            ("an older relay", vouching(serde_json::json!({}))),
            (
                "an earlier invite",
                vouching(serde_json::json!({"addressed": "inv-1"})),
            ),
            (
                "removed before",
                vouching(serde_json::json!({"addressed": "inv-2", "returning": true})),
            ),
            (
                "a higher role than the invite's",
                vouching(serde_json::json!({"addressed": "inv-2", "role": "owner"})),
            ),
            (
                "someone else's address",
                Vouching(Some(serde_json::json!([
                    {"id": "m1", "name": "Eve", "role": "viewer", "admitted": false},
                    {"id": "m2", "name": "Ada", "role": "viewer", "admitted": false, "addressed": "inv-2"},
                ]))),
            ),
            ("a list that can't be read", Vouching(None)),
        ] {
            let d = tempfile::tempdir().unwrap();
            let sous = FakeSous::default();
            let mut h = linked_room(d.path());
            h.joined("m1", "Eve", None, RoomRole::Viewer);
            let token = emailed_token(&mut h);
            let (secret, ask) = key_ask(&h, 1, "m1", &token);
            let out = h.on_frame(ask, &sous, &relay);
            assert!(!h.member("m1").unwrap().admitted, "{case}");
            assert!(!hands_key(&h, &out, &secret, &token), "{case}");
            assert!(request_log(d.path()).is_empty(), "{case}");
            assert!(h.room.emailed_invites.is_empty(), "{case}: spent");
            // The host can still let them in, and they get the key then.
            let (out, done) = h.admit("m1", &sous, &vouching(vouched.clone()));
            done.unwrap();
            assert!(hands_key(&h, &out, &secret, &token), "{case}");
        }
    }

    #[test]
    fn an_invite_not_emailed_to_let_its_address_in_waits_whatever_the_relay_says() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let relay = vouching(serde_json::json!({"addressed": "inv-2"}));
        let mut h = linked_room(d.path());
        let token = link_token(&mut h);
        let (_, ask) = key_ask(&h, 1, "m1", &token);
        h.on_frame(ask, &sous, &relay);
        assert!(!h.member("m1").is_some_and(|m| m.admitted));
    }

    #[test]
    fn a_withdrawn_emailed_invite_lets_nobody_in_even_once_redeemed() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let relay = vouching(serde_json::json!({"addressed": "inv-2"}));
        let mut h = linked_room(d.path());
        let token = emailed_token(&mut h);
        assert_eq!(h.withdraw("inv-2", &relay), Ok(Some(false)));
        assert!(h.room.emailed_invites.is_empty());
        let (secret, ask) = key_ask(&h, 1, "m1", &token);
        let out = h.on_frame(ask, &sous, &relay);
        assert!(!h.member("m1").is_some_and(|m| m.admitted));
        assert!(!hands_key(&h, &out, &secret, &token));
    }

    #[test]
    fn someone_the_host_removed_isnt_let_back_in_by_an_emailed_invite() {
        for returning in [true, false] {
            let d = tempfile::tempdir().unwrap();
            let sous = FakeSous::default();
            let mut h = linked_room(d.path());
            h.room.revoked.push("m1".into());
            h.room.recorded.push("m1".into());
            let token = emailed_token(&mut h);
            let relay = vouching(serde_json::json!({"addressed": "inv-2", "returning": returning}));
            let (secret, ask) = key_ask(&h, 1, "m1", &token);
            let out = h.on_frame(ask, &sous, &relay);
            assert!(!h.member("m1").is_some_and(|m| m.admitted), "{returning}");
            assert!(!hands_key(&h, &out, &secret, &token), "{returning}");
            assert!(h.room.emailed_invites.is_empty(), "{returning}");
        }
    }

    #[test]
    fn removing_someone_leaves_no_unused_emailed_invite_that_another_account_of_theirs_gets_in_by()
    {
        for by_relay in [false, true] {
            let d = tempfile::tempdir().unwrap();
            let sous = FakeSous::default();
            let mut h = linked_room(d.path());
            h.joined("m0", "Ada", None, RoomRole::Viewer);
            h.admitted_now("m0", &sous).1.unwrap();
            // A second invite to the same address, which they never used.
            let token = emailed_token(&mut h);
            let relay = vouching(serde_json::json!({"addressed": "inv-2"}));
            if by_relay {
                let out = r#"{"v":1,"seq":1,"from":"relay","type":"member","body":"","member":"m0","left":true,"taken_out":true}"#;
                h.on_frame(relay_frame(out), &sous, &relay);
            } else {
                h.revoke("m0", &relay).unwrap();
            }
            let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
            assert!(h.member("m0").is_none(), "{by_relay}");
            let (secret, ask) = key_ask(&h, 2, "m1", &token);
            let out = h.on_frame(ask, &sous, &relay);
            assert!(!h.member("m1").is_some_and(|m| m.admitted), "{by_relay}");
            assert!(!hands_key(&h, &out, &secret, &token), "{by_relay}");
        }
    }

    #[test]
    fn someone_whose_domain_mailbox_lapsed_ends_no_emailed_invite() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = linked_room(d.path());
        h.joined("m0", "Ada", None, RoomRole::Viewer);
        let token = emailed_token(&mut h);
        let relay = vouching(serde_json::json!({"addressed": "inv-2"}));
        let left = r#"{"v":1,"seq":1,"from":"relay","type":"member","body":"","member":"m0","left":true,"left_domain":"ibm.com"}"#;
        h.on_frame(relay_frame(left), &sous, &relay);
        let (_, ask) = key_ask(&h, 2, "m1", &token);
        h.on_frame(ask, &sous, &relay);
        assert!(h.member("m1").unwrap().admitted);
    }

    #[test]
    fn a_returnee_the_host_already_knows_of_waits_whatever_the_list_says_now() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = linked_room(d.path());
        h.room.returned.push("m1".into());
        let token = emailed_token(&mut h);
        let (_, ask) = key_ask(&h, 1, "m1", &token);
        let relay = vouching(serde_json::json!({"addressed": "inv-2"}));
        h.on_frame(ask, &sous, &relay);
        assert!(!h.member("m1").is_some_and(|m| m.admitted));
    }

    #[test]
    fn a_returnee_who_asked_to_join_still_waits_for_the_hosts_own_admit() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let relay = asking(&["m1"]);
        let mut h = linked_room(d.path());
        let link = admit_request(&mut h, &relay);
        h.room.returned.push("m1".into());
        let token = crate::guest::parse_link(&link, "").unwrap().token.unwrap();
        let (_, ask) = key_ask(&h, 1, "m1", &token);
        h.on_frame(ask, &sous, &relay);
        assert!(!h.member("m1").is_some_and(|m| m.admitted));
    }

    #[test]
    fn an_invite_the_relay_wont_mark_as_answering_the_request_is_withdrawn() {
        let d = tempfile::tempdir().unwrap();
        let relay = Asking {
            refuse_marks: true,
            ..asking(&["m1"])
        };
        let mut h = linked_room(d.path());
        h.set_requests(relay.join_requests().unwrap(), h.answers());
        let made = h.invite_requester("m1", "Proj", &relay, || {
            relay.invite(RoomRole::Viewer).map(|(i, s)| (i, s, true))
        });
        assert!(made.is_err());
        assert_eq!(*relay.dropped.borrow(), ["req-inv"]);
        assert!(h.room.invites.is_empty() && h.requester_invite("m1").is_none());
        assert_eq!(h.requests()[0].status, JoinStatus::Open);
    }

    #[test]
    fn undoing_admit_withdraws_the_invite_and_opens_the_request_until_they_join() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let relay = asking(&["m1"]);
        let mut h = linked_room(d.path());
        admit_request(&mut h, &relay);
        h.uninvite_requester("m1", &relay).unwrap();
        assert_eq!(*relay.dropped.borrow(), ["req-inv"]);
        assert_eq!(relay.marked.borrow().last().unwrap().1, JoinStatus::Open);
        assert_eq!(h.requests()[0].status, JoinStatus::Open);
        assert!(h.requester_invite("m1").is_none());
        // Admit again, and they use it: Undo can't take them out, Remove does.
        let link = admit_request(&mut h, &relay);
        let token = crate::guest::parse_link(&link, "").unwrap().token.unwrap();
        let (_, ask) = key_ask(&h, 1, "m1", &token);
        h.on_frame(ask, &sous, &relay);
        assert!(h.member("m1").is_some_and(|m| m.admitted));
        assert!(h.requester_invite("m1").is_none(), "spent");
        let marks = relay.marked.borrow().len();
        assert_eq!(
            h.uninvite_requester("m1", &relay),
            Err(REQUESTER_JOINED.into())
        );
        assert_eq!(relay.marked.borrow().len(), marks, "nothing reopened");
    }

    #[test]
    fn dismissing_a_request_withdraws_the_invite_admit_made_and_undo_opens_it_again() {
        let d = tempfile::tempdir().unwrap();
        let relay = asking(&["m1"]);
        let mut h = linked_room(d.path());
        admit_request(&mut h, &relay);
        h.answer_request("m1", JoinStatus::Dismissed, &relay)
            .unwrap();
        assert_eq!(*relay.dropped.borrow(), ["req-inv"]);
        assert!(h.requester_invite("m1").is_none() && h.room.invites.is_empty());
        assert_eq!(h.requests()[0].status, JoinStatus::Dismissed);
        h.answer_request("m1", JoinStatus::Open, &relay).unwrap();
        assert_eq!(h.requests()[0].status, JoinStatus::Open);
    }

    #[test]
    fn a_request_from_someone_the_host_removed_says_so_even_when_its_relay_doesnt() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        h.room.revoked.push("m1".into());
        h.room.returned.push("m2".into());
        // As the room kept for the project's links lists them: it has no members to remove.
        // The project room's relay marks m4 itself; that mark stays.
        let mut m4 = request("m4");
        m4.returning = true;
        let read = vec![request("m1"), request("m2"), request("m3"), m4];
        assert!(h.set_requests(read.clone(), h.answers()));
        let returning: Vec<(&str, bool)> = h
            .requests()
            .iter()
            .map(|r| (r.member.as_str(), r.returning))
            .collect();
        assert_eq!(
            returning,
            [("m1", true), ("m2", true), ("m3", false), ("m4", true)]
        );
        assert!(
            !h.set_requests(read, h.answers()),
            "the same read again changes nothing"
        );
    }

    #[test]
    fn a_request_without_a_usable_address_makes_no_invite() {
        let d = tempfile::tempdir().unwrap();
        let mut relay = asking(&["m1"]);
        relay.requests[0].email = "ada@example.com?bcc=eve@example.com".into();
        let mut h = linked_room(d.path());
        h.set_requests(relay.join_requests().unwrap(), h.answers());
        let made = h.invite_requester("m1", "Proj", &relay, || unreachable!("no invite"));
        assert_eq!(
            made.unwrap_err(),
            "That request to join has no usable email address."
        );
    }

    #[test]
    fn the_relays_requests_to_join_read_as_listed_and_a_new_read_says_whether_it_changed() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        let listed: Vec<JoinRequest> = serde_json::from_value(serde_json::json!([
            {"member": "user_a", "name": "Ada", "email": "a@x.test", "photo": "https://img.clerk.com/a",
             "share": "s1", "status": "dismissed", "created": 1, "returning": true},
            {"member": "user_b", "name": "Bo", "email": "b@x.test", "photo": null,
             "share": "s2", "status": "invited", "created": 2}
        ]))
        .unwrap();
        assert_eq!(listed[0].status, JoinStatus::Dismissed);
        assert!(listed[0].returning && !listed[1].returning);
        assert_eq!(listed[1].photo, None);
        assert!(h.set_requests(listed.clone(), 0));
        assert!(!h.set_requests(listed.clone(), 0));
        // An answer lands while a read is out: that read can't undo it.
        let relay = Asking::default();
        h.answer_request("user_a", JoinStatus::Open, &relay)
            .unwrap();
        assert!(!h.set_requests(listed, 0));
        assert_eq!(h.requests()[0].status, JoinStatus::Open);
        assert!(h.set_requests(Vec::new(), h.answers()));
    }

    fn listed(id: &str, role: RoomRole, admitted: bool) -> Member {
        Member {
            id: id.into(),
            name: id.into(),
            admitted,
            role,
            ..Member::default()
        }
    }

    #[test]
    fn a_moved_room_sends_on_only_people_let_in_and_not_there_yet() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        assert!(
            h.to_forward(&[listed("user_a", RoomRole::Owner, true)], &[], 0)
                .is_empty(),
            "not moved"
        );
        h.room = h.room.moved_to(
            "https://yoke.is",
            "fedcba9876543210fedcba9876543210",
            "org",
            "user_host",
            1,
        );
        h.room.revoked.push("user_gone".into());
        let mut back = listed("user_back", RoomRole::Viewer, true);
        back.returning = true;
        let old = [
            listed("user_host", RoomRole::Owner, true),
            listed("user_a", RoomRole::Owner, true),
            listed("user_v", RoomRole::Viewer, true),
            listed("user_wait", RoomRole::Viewer, false),
            listed("user_gone", RoomRole::Collaborator, true),
            listed("user_there", RoomRole::Collaborator, true),
            listed("user_late", RoomRole::Collaborator, true),
            back,
        ];
        let new = [
            listed("user_there", RoomRole::Collaborator, true),
            listed("user_late", RoomRole::Collaborator, false),
        ];
        assert_eq!(
            h.to_forward(&old, &new, 5),
            vec![
                ("user_a".into(), RoomRole::Owner),
                ("user_v".into(), RoomRole::Viewer),
                ("user_late".into(), RoomRole::Collaborator),
            ]
        );
    }

    #[test]
    fn each_moved_person_gets_only_their_own_roles_link_sealed_to_the_old_room() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        let old_room = h.room.room.clone();
        h.room = h.room.moved_to(
            "https://yoke.is",
            "fedcba9876543210fedcba9876543210",
            "org",
            "user_host",
            1,
        );
        let links = FakeLinks::default();
        let people = [
            ("user_a".to_string(), RoomRole::Owner),
            ("user_v".to_string(), RoomRole::Viewer),
        ];
        let frames = h.moved_notices(&people, &links).unwrap();
        assert_eq!(
            h.room.links.len(),
            2,
            "one reusable link per role, on the new room"
        );
        let secret = |role| {
            h.room
                .links
                .iter()
                .find(|l| l.role == role)
                .unwrap()
                .secret
                .clone()
        };
        for (f, (to, role)) in frames.iter().zip(&people) {
            assert_eq!(f.to.as_deref(), Some(to.as_str()));
            let opened = crate::dm::open(
                &h.key,
                Sender::Host,
                &old_room,
                "user_host",
                to,
                f.body.as_deref().unwrap(),
            )
            .unwrap();
            let crate::dm::Sealed::Moved {
                relay,
                room,
                secret: got,
                ..
            } = opened
            else {
                panic!("not a move notice");
            };
            assert_eq!(
                (relay.as_str(), room.as_str()),
                ("https://yoke.is", "fedcba9876543210fedcba9876543210")
            );
            assert_eq!(got, secret(*role));
        }
        // The same links serve the next pass: none made again.
        h.moved_notices(&people, &links).unwrap();
        assert_eq!(h.room.links.len(), 2);
    }

    #[test]
    fn a_moved_room_keeps_its_key_and_members_and_none_of_the_old_invites() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        h.joined("user_a", "Ana", None, RoomRole::Owner);
        h.room.invites.push("old-invite".into());
        h.lets_addressee_in("old-invite", RoomRole::Viewer);
        h.room.last_seq = 40;
        let r = h.room.moved_to(
            "https://yoke.is/",
            "fedcba9876543210fedcba9876543210",
            "org_2",
            "user_host",
            7,
        );
        assert_eq!(r.key, h.room.key);
        assert_eq!(r.members, h.room.members);
        assert_eq!(
            (r.relay.as_str(), r.org.as_str(), r.last_seq),
            ("https://yoke.is", "org_2", 0)
        );
        assert!(r.invites.is_empty() && r.links.is_empty());
        assert!(r.emailed_invites.is_empty());
        let from = r.moved_from.unwrap();
        assert_eq!(
            (from.relay, from.room, from.host, from.at),
            (
                h.room.relay.clone(),
                h.room.room.clone(),
                "user_host".into(),
                7
            )
        );
    }

    #[test]
    fn a_moved_room_sends_its_removals_to_the_new_relay() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        h.revoke("m1", &Recording::new(true, Vec::new())).unwrap();
        h.room = h.room.moved_to(
            "https://yoke.is",
            "fedcba9876543210fedcba9876543210",
            "org",
            "user_host",
            1,
        );
        let new = Recording::new(true, Vec::new());
        h.refresh(&new).unwrap();
        h.refresh(&new).unwrap();
        assert_eq!(*new.asked.borrow(), ["m1"], "once, on the new relay");
    }

    #[test]
    fn someone_sent_on_is_sent_again_only_after_the_relay_dropped_the_notice() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(d.path());
        h.room = h.room.moved_to(
            "https://yoke.is",
            "fedcba9876543210fedcba9876543210",
            "org",
            "user_host",
            1,
        );
        let old = [listed("user_a", RoomRole::Owner, true)];
        let people = h.to_forward(&old, &[], 1_000);
        assert_eq!(people.len(), 1);
        h.moved_notices(&people, &FakeLinks::default()).unwrap();
        // Made but not sent (the relay couldn't be reached): the next pass sends it.
        assert_eq!(h.to_forward(&old, &[], 1_001).len(), 1);
        let links = h.room.links.clone();
        h.told(&people, &links, 1_000);
        assert!(h
            .to_forward(&old, &[], 1_000 + MOVED_RESEND_MS - 1)
            .is_empty());
        assert_eq!(h.to_forward(&old, &[], 1_000 + MOVED_RESEND_MS).len(), 1);
        // Kept with the room, so a restart doesn't send again early.
        let saved = HostRoom::load(d.path(), &h.room.project).unwrap().unwrap();
        assert!(saved.to_forward(&old, &[], 2_000).is_empty());
    }
}
