//! The host's saved item links. Only the sealed snapshot is sent to the relay.

use crate::item_share_mentions::mentioned;
pub use crate::item_share_mentions::Mention;
use crate::item_share_preview::Preview;
use crate::redact::Level;
use crate::relay::{Api, ItemShareCreated, Token, ITEM_SHARE_STOPPED};
use crate::room::{Room, MAX_PLAIN};
use crate::share_privacy::{Audience, Redaction};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::ErrorKind;
use std::path::PathBuf;
use std::sync::Mutex;

const FILE: &str = "item-shares.json";
const BAD_ROOM: &str = "This project's sharing isn't available.";
const NO_LINK: &str = "This item has no working share link. Create a new one to share it.";
/// A message link sealed at one level can't be sealed at another: its text isn't kept here.
const REPLACED_NOT_REVOKED: &str =
    "The new link works, but the old one couldn't be revoked yet. Try again to revoke it.";
pub const NEW_LINK: &str = "This message's link has to be made again to change that.";
const LOCAL_READ: &str = "Yoke couldn't read the shared-item links saved on this Mac.";
const LOCAL_WRITE: &str = "Yoke couldn't save the shared-item links on this Mac.";

#[derive(Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Message,
    Task,
    Epic,
}

#[derive(Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Target {
    pub kind: Kind,
    pub id: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Visibility {
    Anyone,
    Members,
}

/// The undo logged for a link turned off because its project was removed.
pub const PROJECT_REMOVED: &str = "none: the project was removed";

#[derive(Clone, Serialize)]
pub struct Snapshot {
    pub kind: Kind,
    pub id: String,
    pub title: String,
    pub text: String,
    /// The names the project answers to, from the window. Only those `text` mentions are sealed
    /// into the link; the link keeps the table, so a refresh draws a later mention of a name on it.
    #[serde(skip)]
    pub who: Vec<Mention>,
    /// A message's card preview, which goes with the link's create in plain text; never sealed.
    #[serde(skip)]
    pub preview: Option<Preview>,
    /// The host's name and the full names of the project's people, from the window, for Hide
    /// sensitive data to tell the host and agents (shown) from people (hidden). The link keeps
    /// them, as it keeps `who`, for a refresh.
    #[serde(skip)]
    pub host: Option<String>,
    #[serde(skip)]
    pub names: Vec<String>,
    #[serde(flatten)]
    pub more: More,
}

/// What the link's page reads, sealed: every string in it redacted for the link's audience.
#[derive(Serialize)]
struct Plain {
    kind: Kind,
    id: String,
    title: String,
    text: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    mentions: Vec<Mention>,
    /// How much was hidden, so the page draws placeholders as blurs; absent for members.
    #[serde(skip_serializing_if = "Option::is_none")]
    level: Option<&'static str>,
    #[serde(flatten)]
    more: More,
}

/// What the shared page needs to draw an item as its panel in the app. A snapshot with a
/// `status` carries the description alone in `text`; one without has the status in its words.
#[derive(Clone, Default, Serialize)]
pub struct More {
    /// The project's name, for the page's banner.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    /// The Board column the app shows it in: backlog, blocked, in_progress or done.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<&'static str>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub needs_you: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub risk: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub labels: Vec<String>,
    /// A task's epic, by id; its mark is in `refs`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    /// An epic's tasks, by id, at most as many as fit `refs`; their marks are in `refs`.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<String>,
    /// How many of an epic's tasks are in each Board column, all of them: past the cap on
    /// `refs`, `children` holds only some.
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub task_counts: std::collections::BTreeMap<&'static str, usize>,
    /// The pill of each task or epic the item names or holds: never its title or words.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub refs: Vec<Ref>,
    /// The prefixes of the project's task and epic ids (`yoke`), as its tracker read them, so
    /// Hide sensitive data finds an id the item names even without a pill. Never sealed.
    #[serde(skip)]
    pub id_prefixes: Vec<String>,
}

#[derive(Clone, Serialize, PartialEq, Debug)]
pub struct Ref {
    pub id: String,
    pub epic: bool,
    pub status: &'static str,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub needs_you: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<String>,
}

#[derive(Serialize)]
pub struct LinkView {
    pub url: String,
    pub visibility: Visibility,
    /// Hide sensitive data, as the host last chose it; it changes nothing for members.
    pub hide: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pending: Option<LinkPending>,
    /// A link for anyone sealed before Hide sensitive data, which still shows the original text.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    made_before: bool,
    /// A message's link for anyone with Hide sensitive data on, sealed before Hide hid task and
    /// epic ids and PR numbers: its page still shows them until the link is made again.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    ids_shown: bool,
}

/// A link for anyone that still shows its item's original text, for the host to revoke.
#[derive(Serialize)]
pub struct MadeBefore {
    pub project: String,
    pub target: Target,
    /// Hidden but for task and epic ids and PR numbers (`LinkView::ids_shown`), not unhidden.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub ids_shown: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum LinkPending {
    Visibility,
    Revoke,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum Publication {
    Pending {
        sealed: String,
        /// A message link's card preview, sent with the same create.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        preview: Option<Preview>,
    },
    Live,
    Revoking,
}

#[derive(Serialize, Deserialize)]
struct Saved {
    project: String,
    target: Target,
    room: String,
    relay: String,
    id: String,
    key: String,
    visibility: Visibility,
    #[serde(default)]
    pending_visibility: Option<Visibility>,
    /// Hide sensitive data. A link saved before it existed reads as off, so a refresh reseals an
    /// Anyone link at the floor: its keys and capability links leave it.
    #[serde(default)]
    hide: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    host: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    names: Vec<String>,
    digest: String,
    #[serde(default)]
    refresh_pending: bool,
    publication: Publication,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    who: Vec<Mention>,
    /// Sealed at the level its audience asks for. A link saved before Hide sensitive data
    /// existed reads false: what the relay holds of it was never redacted.
    #[serde(default)]
    redacted: bool,
    /// Sealed by a Yoke whose Hide sensitive data hides task and epic ids and PR numbers. A link
    /// saved before that reads false; a task's or epic's turns true at its next reseal.
    #[serde(default)]
    ids_hidden: bool,
    /// The link made to take this one's place, kept with its key and exact POST until the relay
    /// has it. This one stays live meanwhile, so a failed publish leaves it working.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    next: Option<Box<Saved>>,
    /// The id of the link this one took the place of, until the relay confirms it revoked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    replaces: Option<String>,
}

impl Saved {
    /// Takes in the project's people as they are now, and whether that changed anything. A name
    /// once known stays hidden; the host's own name, never.
    fn learn(&mut self, host: Option<String>, names: &[String]) -> bool {
        let before = (self.host.clone(), self.names.clone());
        if host.is_some() {
            self.host = host;
        }
        for name in names {
            if !self.names.contains(name) {
                self.names.push(name.clone());
            }
        }
        let host = self.host.clone();
        self.names.retain(|name| Some(name) != host.as_ref());
        before != (self.host.clone(), self.names.clone())
    }

    fn matches(&self, project: &str, target: &Target, room: &Room) -> bool {
        self.project == project
            && &self.target == target
            && self.room == room.room
            && self.relay == room.relay.trim_end_matches('/')
    }

    fn view(&self) -> Option<LinkView> {
        if !matches!(self.publication, Publication::Live) {
            return None;
        }
        if self.pending_visibility.is_some() {
            return Some(self.unconfirmed(LinkPending::Visibility));
        }
        Some(LinkView {
            url: format!("{}/s/{}/{}#k={}", self.relay, self.room, self.id, self.key),
            visibility: self.visibility,
            hide: self.hide,
            pending: None,
            made_before: self.made_before(),
            ids_shown: self.ids_shown(),
        })
    }

    fn unconfirmed(&self, pending: LinkPending) -> LinkView {
        LinkView {
            url: String::new(),
            visibility: self.visibility,
            hide: self.hide,
            pending: Some(pending),
            made_before: self.made_before(),
            ids_shown: self.ids_shown(),
        }
    }

    /// Open to anyone with the link while the relay still holds its unredacted snapshot. A
    /// message's link is never sealed again; a task's or epic's leaves this once a refresh
    /// reseals it at the floor, which it can't while its tracker can't be read or lost the item.
    /// A revoke that didn't finish leaves it served, so it stays listed for Revoke to try again.
    fn made_before(&self) -> bool {
        !self.redacted
            && self.visibility == Visibility::Anyone
            && !matches!(self.publication, Publication::Pending { .. })
    }

    /// A message's link for anyone with Hide sensitive data on, sealed before Hide hid ids. A
    /// message's link is never sealed again here, so it shows them until it is made again.
    fn ids_shown(&self) -> bool {
        // The link this one replaced may still show them until the relay confirms it revoked.
        if self.replaces.is_some() {
            return true;
        }
        self.target.kind == Kind::Message
            && self.redacted
            && !self.ids_hidden
            && self.visibility == Visibility::Anyone
            && self.hide
            && !matches!(self.publication, Publication::Pending { .. })
    }

    /// The redaction this link's snapshot is sealed with, from its saved audience and Hide.
    fn redaction(&self) -> Redaction {
        redaction(
            self.visibility,
            self.hide,
            &self.host,
            &self.who,
            &self.names,
        )
    }
}

/// The project and item that this Mac's link `share` in `room` publishes, for Open in app on a
/// page whose ids are hidden.
pub fn shared_in(dir: &std::path::Path, room: &str, share: &str) -> Option<(String, Target)> {
    saved_link(dir, share)
        .filter(|s| s.room == room)
        .map(|s| (s.project, s.target))
}

fn saved_link(dir: &std::path::Path, share: &str) -> Option<Saved> {
    let saved: Vec<Saved> = serde_json::from_slice(&fs::read(dir.join(FILE)).ok()?).ok()?;
    saved.into_iter().find(|s| s.id == share)
}

/// The item that the shared link `share` in `dir` publishes, as this Mac saved it.
pub fn shared_item(dir: &std::path::Path, share: &str) -> Option<Target> {
    saved_link(dir, share).map(|s| s.target)
}

/// The longest reply, in characters, that a shared item page may post.
pub const REPLY_MAX: usize = 4000;

/// A reply posted on the page of this Mac's live link `share` in `room`, opened with that link's
/// key: the item it answers and its words. None when this Mac has no live link by that id in that
/// room, or the reply doesn't open with the link's key or isn't one.
pub fn open_reply(
    dir: &std::path::Path,
    room: &str,
    share: &str,
    sealed: &str,
) -> Option<(Target, String)> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Reply {
        text: String,
    }
    let saved: Vec<Saved> = serde_json::from_slice(&fs::read(dir.join(FILE)).ok()?).ok()?;
    let link = saved
        .into_iter()
        .find(|s| s.id == share && s.room == room && matches!(s.publication, Publication::Live))?;
    let key = B64.decode(&link.key).ok()?;
    let key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &key).ok()?);
    let mut envelope = B64.decode(sealed).ok()?;
    if envelope.len() <= 12 {
        return None;
    }
    let nonce = Nonce::try_assume_unique_for_key(&envelope[..12]).ok()?;
    let plain = key
        .open_in_place(nonce, Aad::empty(), &mut envelope[12..])
        .ok()?;
    let text = serde_json::from_slice::<Reply>(plain).ok()?.text;
    let text = text.trim();
    if text.is_empty() || text.chars().count() > REPLY_MAX {
        return None;
    }
    Some((link.target, text.to_string()))
}

impl Target {
    /// What a reply from the item's shared page is about, ahead of its words in the chat.
    pub fn reply_context(&self) -> String {
        let kind = match self.kind {
            Kind::Message => "message",
            Kind::Task => "task",
            Kind::Epic => "epic",
        };
        format!("Reply on the shared {kind} {}", self.id)
    }
}

pub struct Shares {
    dir: PathBuf,
    operations: Mutex<()>,
}

impl Shares {
    /// The project and item this Mac's link `share` in `room` publishes.
    pub fn shared_in(&self, room: &str, share: &str) -> Option<(String, Target)> {
        shared_in(&self.dir, room, share)
    }

    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            operations: Mutex::new(()),
        }
    }

    fn load(&self) -> Result<Vec<Saved>, String> {
        match fs::read(self.dir.join(FILE)) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| LOCAL_READ.into()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(Vec::new()),
            Err(_) => Err(LOCAL_READ.into()),
        }
    }

    fn save(&self, shares: &[Saved]) -> Result<(), String> {
        let value = serde_json::to_value(shares).map_err(|_| LOCAL_WRITE.to_string())?;
        fs::create_dir_all(&self.dir).map_err(|_| LOCAL_WRITE.to_string())?;
        crate::setup::write_private(&self.dir.join(FILE), &value)
            .map_err(|_| LOCAL_WRITE.to_string())
    }

    pub fn get(
        &self,
        project: &str,
        target: &Target,
        room: &Room,
    ) -> Result<Option<LinkView>, String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        Ok(self
            .load()?
            .iter()
            .find(|share| share.matches(project, target, room))
            .and_then(|share| match share.publication {
                Publication::Revoking => Some(share.unconfirmed(LinkPending::Revoke)),
                _ => share.view(),
            }))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create(
        &self,
        project: &str,
        target: &Target,
        snapshot: &Snapshot,
        visibility: Visibility,
        hide: bool,
        room: &Room,
        api: &Api,
        may_send: &dyn Fn() -> bool,
    ) -> Result<LinkView, String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        check_room(project, room, api)?;
        if !may_send() {
            return Err(ITEM_SHARE_STOPPED.into());
        }
        let mut shares = self.load()?;
        let at = shares
            .iter()
            .position(|share| share.matches(project, target, room));
        let asked = || {
            redaction(
                visibility,
                hide,
                &snapshot.host,
                &snapshot.who,
                &snapshot.names,
            )
        };
        let at = if let Some(at) = at {
            if let Some(link) = shares[at].view() {
                return Ok(link);
            }
            let share = &shares[at];
            let superseded = match &share.publication {
                Publication::Pending { preview, .. } => {
                    share.visibility != visibility
                        || share.hide != hide
                        || preview.as_ref() != card_preview(target, snapshot)
                        || share.digest
                            != fingerprint(
                                &snapshot_bytes(target, snapshot, &snapshot.who, &asked())?.0,
                            )
                }
                _ => false,
            };
            if superseded {
                // The earlier POST may have landed with what the host no longer asks for. Its
                // record stays until the relay confirms the id is gone.
                api.revoke_item_share(&share.id)?;
                self.prepare(
                    &mut shares,
                    project,
                    target,
                    snapshot,
                    visibility,
                    hide,
                    room,
                )?
            } else if matches!(shares[at].publication, Publication::Revoking) {
                // Finish an earlier explicit revoke before a new link can be made.
                self.finish_revoke(&mut shares, at, api)?;
                self.prepare(
                    &mut shares,
                    project,
                    target,
                    snapshot,
                    visibility,
                    hide,
                    room,
                )?
            } else {
                at
            }
        } else {
            self.prepare(
                &mut shares,
                project,
                target,
                snapshot,
                visibility,
                hide,
                room,
            )?
        };
        let share = &shares[at];
        let Publication::Pending { sealed, preview } = &share.publication else {
            return Err(NO_LINK.into());
        };
        if let ItemShareCreated::IdUsed = api.create_item_share(
            &share.id,
            share.visibility,
            sealed,
            share.redaction().level(),
            preview.as_ref(),
            may_send,
        )? {
            // The previous POST may have landed before a crash or timeout. An id alone
            // also names a tombstone or a conflicting share, so verify the actual bytes.
            if api.read_item_share(&share.id, may_send)?.as_deref() != Some(sealed.as_str()) {
                shares.remove(at);
                self.save(&shares)?;
                return Err(NO_LINK.into());
            }
        }
        shares[at].publication = Publication::Live;
        self.save(&shares)?;
        let share = &shares[at];
        self.log(share, "item_create", "revoke the link");
        share.view().ok_or_else(|| NO_LINK.into())
    }

    #[allow(clippy::too_many_arguments)]
    fn prepare(
        &self,
        shares: &mut Vec<Saved>,
        project: &str,
        target: &Target,
        snapshot: &Snapshot,
        visibility: Visibility,
        hide: bool,
        room: &Room,
    ) -> Result<usize, String> {
        let share = sealed_link(project, target, snapshot, visibility, hide, room)?;
        shares.retain(|share| !share.matches(project, target, room));
        let at = shares.len();
        shares.push(share);
        // Keep the only copy of the link key and the exact POST before contacting the relay.
        self.save(shares)?;
        Ok(at)
    }

    /// Make the link to `target` again from `snapshot`, for `visibility` and `hide`: the new link
    /// is published first and the old one revoked after, so the old one works until the new one
    /// does, and stays when publishing fails.
    #[allow(clippy::too_many_arguments)]
    pub fn replace(
        &self,
        project: &str,
        target: &Target,
        snapshot: &Snapshot,
        visibility: Visibility,
        hide: bool,
        room: &Room,
        api: &Api,
        may_send: &dyn Fn() -> bool,
    ) -> Result<LinkView, String> {
        let operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        check_room(project, room, api)?;
        if !may_send() {
            return Err(ITEM_SHARE_STOPPED.into());
        }
        let mut shares = self.load()?;
        let Some(at) = live_at(&shares, project, target, room) else {
            drop(operation);
            return self.create(
                project, target, snapshot, visibility, hide, room, api, may_send,
            );
        };
        self.finish_replacing(&mut shares, at, api)?;
        if let Some(earlier) = &shares[at].next {
            // An earlier attempt's POST may have landed: its id is revoked before another is made.
            api.revoke_item_share(&earlier.id)?;
            shares[at].next = None;
            self.save(&shares)?;
        }
        let next = sealed_link(project, target, snapshot, visibility, hide, room)?;
        shares[at].next = Some(Box::new(next));
        // Keep the new link's key and exact POST before contacting the relay.
        self.save(&shares)?;
        let next = shares[at].next.as_deref().ok_or(NO_LINK)?;
        let Publication::Pending { sealed, preview } = &next.publication else {
            return Err(NO_LINK.into());
        };
        if let ItemShareCreated::IdUsed = api.create_item_share(
            &next.id,
            next.visibility,
            sealed,
            next.redaction().level(),
            preview.as_ref(),
            may_send,
        )? {
            if api.read_item_share(&next.id, may_send)?.as_deref() != Some(sealed.as_str()) {
                shares[at].next = None;
                self.save(&shares)?;
                return Err(NO_LINK.into());
            }
        }
        let mut next = *shares[at].next.take().ok_or(NO_LINK)?;
        next.publication = Publication::Live;
        next.replaces = Some(shares[at].id.clone());
        shares[at] = next;
        // The old id is kept on the new link, so its revoke is finished later if this one fails.
        self.save(&shares)?;
        self.log(&shares[at], "item_create", "revoke the link");
        self.finish_replacing(&mut shares, at, api)
            .map_err(|_| REPLACED_NOT_REVOKED.to_string())?;
        shares[at].view().ok_or_else(|| NO_LINK.into())
    }

    /// Finish revoking the link that the one to `target` replaced, when the relay hadn't
    /// confirmed it yet.
    pub fn finish_replaced(
        &self,
        project: &str,
        target: &Target,
        room: &Room,
        api: &Api,
    ) -> Result<(), String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        check_room(project, room, api)?;
        let mut shares = self.load()?;
        match live_at(&shares, project, target, room) {
            Some(at) => self.finish_replacing(&mut shares, at, api),
            None => Ok(()),
        }
    }

    fn finish_replacing(&self, shares: &mut [Saved], at: usize, api: &Api) -> Result<(), String> {
        let Some(old) = shares[at].replaces.clone() else {
            return Ok(());
        };
        api.revoke_item_share(&old)?;
        shares[at].replaces = None;
        self.save(shares)?;
        let project = &shares[at].project;
        crate::rooms::log_link(
            &self.dir,
            project,
            "item_revoke",
            &old,
            None,
            "create a new link",
            None,
        );
        Ok(())
    }
}

/// A new link to `target`, sealed from `snapshot` at the level `visibility` and `hide` ask for,
/// waiting to be published.
fn sealed_link(
    project: &str,
    target: &Target,
    snapshot: &Snapshot,
    visibility: Visibility,
    hide: bool,
    room: &Room,
) -> Result<Saved, String> {
    let redaction = redaction(
        visibility,
        hide,
        &snapshot.host,
        &snapshot.who,
        &snapshot.names,
    );
    let (plain, _) = snapshot_bytes(target, snapshot, &snapshot.who, &redaction)?;
    let key = random::<32>()?;
    let sealed = seal(&key, &plain)?;
    let id = random::<16>()?
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    Ok(Saved {
        project: project.into(),
        target: target.clone(),
        room: room.room.clone(),
        relay: room.relay.trim_end_matches('/').into(),
        id,
        key: B64.encode(key),
        visibility,
        pending_visibility: None,
        hide,
        host: snapshot.host.clone(),
        names: snapshot.names.clone(),
        digest: fingerprint(&plain),
        refresh_pending: false,
        publication: Publication::Pending {
            sealed,
            preview: card_preview(target, snapshot).cloned(),
        },
        who: snapshot.who.clone(),
        redacted: true,
        ids_hidden: true,
        next: None,
        replaces: None,
    })
}

impl Shares {
    /// Whether changing the link to `target` to `visibility` and `hide` takes a new link: a
    /// message's text isn't kept here, so its link is made again from the message to be sealed
    /// at another level for anyone with the link.
    pub fn needs_new_link(
        &self,
        project: &str,
        target: &Target,
        visibility: Visibility,
        hide: bool,
        room: &Room,
    ) -> Result<bool, String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        let shares = self.load()?;
        let at = live_at(&shares, project, target, room).ok_or(NO_LINK)?;
        let share = &shares[at];
        // One sealed before ids were hidden is made again even for the audience it has now.
        let ids = share.ids_shown() && visibility == Visibility::Anyone && hide;
        Ok(target.kind == Kind::Message && (ids || resealed_for_anyone(share, visibility, hide)))
    }

    /// Change who can open the link and whether it hides sensitive data. A change that hides more
    /// publishes the snapshot sealed for it before the relay widens the link, and one that hides
    /// less narrows the link first, so text is never shown to an audience it wasn't hidden for.
    /// `snapshot` is the item as it is now, to seal again: a task's or an epic's.
    #[allow(clippy::too_many_arguments)]
    pub fn set_visibility(
        &self,
        project: &str,
        target: &Target,
        visibility: Visibility,
        hide: bool,
        snapshot: &dyn Fn() -> Result<Snapshot, String>,
        room: &Room,
        api: &Api,
        may_send: &dyn Fn() -> bool,
    ) -> Result<LinkView, String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        check_room(project, room, api)?;
        if !may_send() {
            return Err(ITEM_SHARE_STOPPED.into());
        }
        let mut shares = self.load()?;
        let at = live_at(&shares, project, target, room).ok_or(NO_LINK)?;
        let before = shares[at].visibility;
        let before_hide = shares[at].hide;
        let pending = shares[at].pending_visibility;
        if pending.is_none() && before == visibility && before_hide == hide {
            return shares[at].view().ok_or_else(|| NO_LINK.into());
        }
        if target.kind == Kind::Message && resealed_for_anyone(&shares[at], visibility, hide) {
            return Err(NEW_LINK.into());
        }
        let old = shares[at].redaction().level();
        let new = redaction(
            visibility,
            hide,
            &shares[at].host,
            &shares[at].who,
            &shares[at].names,
        )
        .level();
        let reseal = target.kind != Kind::Message && new != old;
        // Hiding more needs the item's words before anything is sent; hiding less reads them only
        // after the link is narrowed, so a tracker that can't be read never holds a narrowing back.
        let widened = match reseal && new > old {
            true => Some(snapshot()?),
            false => None,
        };
        shares[at].pending_visibility = Some(visibility);
        self.save(&shares)?;
        let patch = |shares: &[Saved]| -> Result<(), String> {
            if before != visibility || pending.is_some() {
                api.set_item_share_visibility(&shares[at].id, visibility, may_send)?;
            }
            Ok(())
        };
        let publish = |shares: &mut Vec<Saved>, read: Option<Snapshot>| -> Result<(), String> {
            if !reseal {
                return Ok(());
            }
            let snapshot = match read {
                Some(snapshot) => snapshot,
                None => snapshot()?,
            };
            let share = &shares[at];
            let redaction = redaction(visibility, hide, &share.host, &share.who, &share.names);
            let (plain, level) = snapshot_bytes(target, &snapshot, &share.who, &redaction)?;
            let key = B64.decode(&share.key).map_err(|_| LOCAL_READ.to_string())?;
            api.replace_item_share(&share.id, &seal(&key, &plain)?, level, may_send)?;
            shares[at].digest = fingerprint(&plain);
            shares[at].refresh_pending = false;
            shares[at].redacted = true;
            shares[at].ids_hidden = true;
            Ok(())
        };
        if new > old {
            publish(&mut shares, widened)?;
            patch(&shares)?;
        } else {
            patch(&shares)?;
            // Narrowed, the relay still holds the more hidden text, which is safe to show. The
            // refresh loop seals the item again for its new readers when this can't yet.
            if publish(&mut shares, None).is_err() {
                shares[at].refresh_pending = true;
            }
        }
        shares[at].visibility = visibility;
        shares[at].hide = hide;
        shares[at].pending_visibility = None;
        self.save(&shares)?;
        if before != visibility || pending.is_some_and(|requested| requested != visibility) {
            let undo = match before {
                Visibility::Anyone => "allow anyone with the link again",
                Visibility::Members => "limit the link to project members again",
            };
            self.log(&shares[at], "item_visibility", undo);
        }
        if before_hide != hide && visibility == Visibility::Anyone {
            let undo = if before_hide {
                "hide sensitive data again"
            } else {
                "show sensitive data again"
            };
            self.log(&shares[at], "item_hide", undo);
        }
        shares[at].view().ok_or_else(|| NO_LINK.into())
    }

    /// The project's people as the window knows them now. Hide sensitive data goes on hiding everyone
    /// the link has known (someone who left included) and starts hiding someone who joined since;
    /// the refresh loop seals the item again when that changes what it shows.
    pub fn learn_people(
        &self,
        project: &str,
        target: &Target,
        room: &Room,
        host: Option<String>,
        names: &[String],
    ) -> Result<(), String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        let mut shares = self.load()?;
        let Some(at) = live_at(&shares, project, target, room) else {
            return Ok(());
        };
        if shares[at].learn(host, names) {
            self.save(&shares)?;
        }
        Ok(())
    }

    pub fn revoke(
        &self,
        project: &str,
        target: &Target,
        room: &Room,
        api: &Api,
    ) -> Result<(), String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        check_room(project, room, api)?;
        let mut shares = self.load()?;
        let Some(at) = shares
            .iter()
            .position(|share| share.matches(project, target, room))
        else {
            return Ok(());
        };
        if !matches!(shares[at].publication, Publication::Revoking) {
            shares[at].publication = Publication::Revoking;
            // A lost DELETE response must never let the window redisplay the old link.
            self.save(&shares)?;
        }
        self.finish_revoke(&mut shares, at, api)
    }

    /// Revoke the link at `at` on the relay and forget it, with a replacement not yet confirmed
    /// and the link it replaced, so neither stays open once its record is gone.
    fn finish_revoke(&self, shares: &mut Vec<Saved>, at: usize, api: &Api) -> Result<(), String> {
        if let Some(next) = &shares[at].next {
            api.revoke_item_share(&next.id)?;
            shares[at].next = None;
            self.save(shares)?;
        }
        self.finish_replacing(shares, at, api)?;
        api.revoke_item_share(&shares[at].id)?;
        let revoked = shares.remove(at);
        self.save(shares)?;
        self.log(&revoked, "item_revoke", "create a new link");
        Ok(())
    }

    /// At launch, finish revoking the links of projects removed before. `projects` reads the ids
    /// on the project list; with no list read, nothing is revoked. It is read after the links, so
    /// a project added since can't have a link here that its list lacks.
    pub fn forget_removed(
        &self,
        projects: impl FnOnce() -> Option<Vec<String>>,
        base: &str,
        token: &Token,
    ) -> Result<(), String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        let shares = self.load()?;
        let Some(projects) = projects() else {
            return Ok(());
        };
        let gone = |id: &str| !projects.iter().any(|p| p == id);
        self.forget(shares, &gone, base, token, PROJECT_REMOVED)
    }

    /// Revoke on the relay every link of the project `project`, in whichever room each was made:
    /// the project's own, or the one kept for its links alone. Each revoke is logged with `undo`.
    pub fn forget_project(
        &self,
        project: &str,
        base: &str,
        token: &Token,
        undo: &str,
    ) -> Result<(), String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        self.forget(self.load()?, &|id| id == project, base, token, undo)
    }

    /// Revoke the links of every project that `gone` names, logging `undo` for each. Each record
    /// is kept until its relay confirms, so a later try finishes what this one couldn't.
    fn forget(
        &self,
        mut shares: Vec<Saved>,
        gone: &dyn Fn(&str) -> bool,
        base: &str,
        token: &Token,
        undo: &str,
    ) -> Result<(), String> {
        let mut first = None;
        let mut at = 0;
        while at < shares.len() {
            let share = &shares[at];
            if !gone(&share.project) {
                at += 1;
                continue;
            }
            // Never send the sign-in to a relay this app no longer uses.
            let revoked = if crate::relay::trusted(&share.relay, base) {
                let api = Api::at(&share.relay, &share.room, token.clone());
                // A replacement not yet confirmed, and the link one replaced, go with it.
                let next = share.next.as_ref().map(|next| next.id.as_str());
                next.into_iter()
                    .chain(share.replaces.as_deref())
                    .chain([share.id.as_str()])
                    .try_for_each(|id| api.forget_item_share(id))
            } else {
                Err(format!(
                    "a link of {} is on a server Yoke no longer uses",
                    share.project
                ))
            };
            match revoked {
                Ok(()) => {
                    let revoked = shares.remove(at);
                    self.save(&shares)?;
                    self.log(&revoked, "item_revoke", undo);
                }
                Err(error) => {
                    first.get_or_insert(error);
                    at += 1;
                }
            }
        }
        first.map_or(Ok(()), Err)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn refresh(
        &self,
        project: &str,
        target: &Target,
        snapshot: &Snapshot,
        people: &[String],
        room: &Room,
        api: &Api,
        may_send: &dyn Fn() -> bool,
    ) -> Result<bool, String> {
        if target.kind == Kind::Message || !may_send() {
            return Ok(false);
        }
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        check_room(project, room, api)?;
        let mut shares = self.load()?;
        let Some(at) = live_at(&shares, project, target, room) else {
            return Ok(false);
        };
        // Someone who joined since is hidden from this pass on, as Hide sensitive data promises.
        if shares[at].learn(None, people) {
            self.save(&shares)?;
        }
        // The refresh loop reads the tracker, not the window: it keeps the table the link was made with.
        let who = if snapshot.who.is_empty() {
            &shares[at].who
        } else {
            &snapshot.who
        };
        let redaction = shares[at].redaction();
        let (plain, level) = snapshot_bytes(target, snapshot, who, &redaction)?;
        let digest = fingerprint(&plain);
        let share = &shares[at];
        if share.pending_visibility.is_some()
            || (share.digest == digest && !share.refresh_pending)
            || !may_send()
        {
            return Ok(false);
        }
        let key = B64.decode(&share.key).map_err(|_| LOCAL_READ.to_string())?;
        let sealed = seal(&key, &plain)?;
        // A timed-out write may have arrived. Refresh again even if the item reverted
        // to its previously confirmed text before the next pass.
        if !shares[at].refresh_pending {
            shares[at].refresh_pending = true;
            self.save(&shares)?;
        }
        api.replace_item_share(&shares[at].id, &sealed, level, may_send)?;
        shares[at].digest = digest;
        shares[at].refresh_pending = false;
        shares[at].redacted = true;
        shares[at].ids_hidden = true;
        self.save(&shares)?;
        Ok(true)
    }

    /// The links for anyone made before Hide sensitive data that still show their original text,
    /// and the message links hidden before Hide hid ids. None is revoked or made again here: the
    /// host chooses.
    pub fn made_before(&self) -> Result<Vec<MadeBefore>, String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        Ok(self
            .load()?
            .into_iter()
            .filter(|share| share.made_before() || share.ids_shown())
            .map(|share| MadeBefore {
                ids_shown: share.ids_shown(),
                project: share.project,
                target: share.target,
            })
            .collect())
    }

    pub fn live_items(&self) -> Result<Vec<(String, Target)>, String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        Ok(self
            .load()?
            .into_iter()
            .filter(|share| {
                share.target.kind != Kind::Message
                    && matches!(share.publication, Publication::Live)
                    && share.pending_visibility.is_none()
            })
            .map(|share| (share.project, share.target))
            .collect())
    }

    fn log(&self, share: &Saved, action: &str, undo: &str) {
        crate::rooms::log_link(
            &self.dir,
            &share.project,
            action,
            &share.id,
            None,
            undo,
            None,
        );
    }
}

fn live_at(shares: &[Saved], project: &str, target: &Target, room: &Room) -> Option<usize> {
    shares.iter().position(|share| {
        matches!(share.publication, Publication::Live) && share.matches(project, target, room)
    })
}

fn check_room(project: &str, room: &Room, api: &Api) -> Result<(), String> {
    let relay = tauri::Url::parse(&room.relay).map_err(|_| BAD_ROOM)?;
    if project != room.project
        || room.room.len() != 32
        || !room
            .room
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
        || !api.is_for_item_room(room)
        || !matches!(relay.scheme(), "http" | "https")
        || relay.host_str().is_none()
        || !relay.username().is_empty()
        || relay.password().is_some()
        || relay.query().is_some()
        || relay.fragment().is_some()
    {
        return Err(BAD_ROOM.into());
    }
    Ok(())
}

/// Hide sensitive data for a link seen by `visibility`, telling the host and the project's agents
/// (shown) from its people (hidden) by the names the window gave when the link was made.
fn redaction(
    visibility: Visibility,
    hide: bool,
    host: &Option<String>,
    who: &[Mention],
    names: &[String],
) -> Redaction {
    let audience = match visibility {
        Visibility::Anyone => Audience::Anyone,
        Visibility::Members => Audience::Members,
    };
    let host = host.clone().unwrap_or_default();
    let people = crate::item_share_preview::people(host, who, names.to_vec());
    Redaction::for_link(&audience, hide).with_people(people)
}

/// Whether changing `share` to `visibility` and `hide` changes what anyone with the link may read.
fn resealed_for_anyone(share: &Saved, visibility: Visibility, hide: bool) -> bool {
    visibility == Visibility::Anyone && (share.visibility != visibility || share.hide != hide)
}

/// The bytes a link's key seals, and the level they were redacted at. Every string the page reads
/// passes through `redaction`; only ids, statuses, priorities and counts go as they are, and with
/// Hide sensitive data on a link for anyone, task and epic ids go as aliases and PR numbers masked.
fn snapshot_bytes(
    target: &Target,
    snapshot: &Snapshot,
    who: &[Mention],
    redaction: &Redaction,
) -> Result<(Vec<u8>, Level), String> {
    if target.id.is_empty() || target.kind != snapshot.kind || target.id != snapshot.id {
        return Err("That snapshot doesn't match the selected item.".into());
    }
    let level = redaction.level();
    let mut more = snapshot.more.clone();
    let mut id = snapshot.id.clone();
    let hidden = (level == Level::Full).then(|| {
        let own = (snapshot.kind != Kind::Message).then_some(snapshot.id.as_str());
        // Only what the page draws as a pill gets an alias. Each of an epic's `children` has a
        // pill (`snapshot_from_beads` takes them from `refs`); one without would go.
        let ids = crate::item_share_ids::Ids::new(
            own.into_iter()
                .chain(more.parent.as_deref())
                .chain(more.refs.iter().map(|r| r.id.as_str())),
            more.id_prefixes.iter().map(String::as_str),
        )
        .with_epics(
            own.filter(|_| snapshot.kind == Kind::Epic)
                .into_iter()
                .chain(more.parent.as_deref())
                .chain(more.refs.iter().filter(|r| r.epic).map(|r| r.id.as_str())),
        );
        if snapshot.kind != Kind::Message {
            id = ids.alias(&snapshot.id);
        }
        more.parent = more.parent.as_deref().map(|p| ids.alias(p));
        more.children = more
            .children
            .iter()
            .filter(|c| ids.has_alias(c))
            .map(|c| ids.alias(c))
            .collect();
        for r in &mut more.refs {
            r.id = ids.alias(&r.id);
        }
        ids
    });
    // The page draws pills only in the item's words, so everything else masks every id.
    let text = |s: &str| {
        let s = redaction.text(s);
        match &hidden {
            Some(ids) => ids.masked(&s),
            None => s,
        }
    };
    let words = |s: &str| {
        let s = redaction.text(s);
        match &hidden {
            Some(ids) => ids.text(&s),
            None => s,
        }
    };
    let mentions = mentioned(&snapshot.text, who)
        .into_iter()
        // Under Full a person's name is hidden in the text, so their pill and photo go too.
        .filter(|m| level != Level::Full || m.agent.is_some())
        .map(|m| Mention {
            name: redaction.name(&m.name),
            ..m
        })
        .collect();
    more.project = more.project.as_deref().map(text);
    more.size = more.size.as_deref().map(text);
    more.risk = more.risk.as_deref().map(text);
    more.labels = more.labels.iter().map(|l| text(l)).collect();
    for r in &mut more.refs {
        r.size = r.size.as_deref().map(text);
    }
    let plain = Plain {
        kind: snapshot.kind,
        id,
        title: text(&snapshot.title),
        text: words(&snapshot.text),
        mentions,
        level: (level != Level::None).then(|| level.as_str()),
        more,
    };
    let bytes = serde_json::to_vec(&plain).map_err(|_| "Yoke couldn't prepare this item.")?;
    if bytes.len() > MAX_PLAIN {
        return Err("This item is too large to share as a link.".into());
    }
    Ok((bytes, level))
}

/// The card preview a link to `target` is created with: a message's, never a task's or an epic's.
fn card_preview<'a>(target: &Target, snapshot: &'a Snapshot) -> Option<&'a Preview> {
    snapshot
        .preview
        .as_ref()
        .filter(|_| target.kind == Kind::Message)
}

fn fingerprint(plain: &[u8]) -> String {
    B64.encode(Sha256::digest(plain))
}

fn random<const N: usize>() -> Result<[u8; N], String> {
    let mut bytes = [0; N];
    getrandom::getrandom(&mut bytes).map_err(|_| "Yoke couldn't make a secure link.")?;
    Ok(bytes)
}

fn seal(key: &[u8], plain: &[u8]) -> Result<String, String> {
    let failed = |_| "Yoke couldn't encrypt this shared item.".to_string();
    let key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, key).map_err(failed)?);
    let nonce = random::<12>()?;
    let mut body = plain.to_vec();
    key.seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::empty(), &mut body)
        .map_err(failed)?;
    let mut envelope = nonce.to_vec();
    envelope.extend(body);
    Ok(B64.encode(envelope))
}

/// Saves a live link to `target` as this Mac's, for tests: its key.
#[cfg(test)]
pub(crate) fn live_link(dir: &std::path::Path, room: &str, share: &str, target: Target) -> Vec<u8> {
    let key = random::<32>().unwrap();
    let mut saved: Vec<Saved> = fs::read(dir.join(FILE))
        .ok()
        .map(|b| serde_json::from_slice(&b).unwrap())
        .unwrap_or_default();
    saved.push(Saved {
        project: "P".into(),
        target,
        room: room.into(),
        relay: "https://relay.test".into(),
        id: share.into(),
        key: B64.encode(key),
        visibility: Visibility::Anyone,
        pending_visibility: None,
        hide: false,
        host: None,
        names: Vec::new(),
        digest: String::new(),
        refresh_pending: false,
        publication: Publication::Live,
        who: Vec::new(),
        redacted: false,
        ids_hidden: false,
        next: None,
        replaces: None,
    });
    fs::write(dir.join(FILE), serde_json::to_vec(&saved).unwrap()).unwrap();
    key.to_vec()
}

/// A reply as a shared item page seals it, for tests.
#[cfg(test)]
pub(crate) fn seal_reply(key: &[u8], reply: &serde_json::Value) -> String {
    seal(key, reply.to_string().as_bytes()).unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::mpsc;
    use std::sync::Arc;
    use std::time::Duration;

    const PROJECT: &str = "p";
    const ROOM: &str = "0123456789abcdef0123456789abcdef";
    const CONTENT: &str = "only the selected item's text";

    fn serve(
        requests: usize,
        mut reply: impl FnMut(usize, &str) -> String + Send + 'static,
    ) -> (Room, Api, mpsc::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (send, received) = mpsc::channel();
        std::thread::spawn(move || {
            for at in 0..requests {
                let (mut socket, _) = listener.accept().unwrap();
                let request = crate::relay::read_whole(&mut socket);
                let response = reply(at, &request);
                send.send(request).unwrap();
                socket.write_all(response.as_bytes()).unwrap();
            }
        });
        let room = crate::room::new_room(PROJECT, &base, ROOM, "org_test", 0);
        let api = Api::with_token(&room, Arc::new(|| Ok("host-token".into())));
        (room, api, received)
    }

    fn item(kind: Kind, text: &str) -> (Target, Snapshot) {
        (
            Target {
                kind,
                id: "only-this-item".into(),
            },
            Snapshot {
                kind,
                id: "only-this-item".into(),
                title: "Selected item".into(),
                text: text.into(),
                who: Vec::new(),
                preview: None,
                host: None,
                names: Vec::new(),
                more: Default::default(),
            },
        )
    }

    fn incoming(rx: &mpsc::Receiver<String>) -> String {
        rx.recv_timeout(Duration::from_secs(4)).unwrap()
    }

    fn body(request: &str) -> serde_json::Value {
        serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap()
    }

    fn reply(status: &str, body: &str) -> String {
        crate::relay::json_reply(status, body)
    }

    fn decrypt(link: &LinkView, sealed: &str) -> serde_json::Value {
        let key = B64.decode(link.url.split_once("#k=").unwrap().1).unwrap();
        let key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &key).unwrap());
        let mut envelope = B64.decode(sealed).unwrap();
        let nonce = Nonce::try_assume_unique_for_key(&envelope[..12]).unwrap();
        serde_json::from_slice(
            key.open_in_place(nonce, Aad::empty(), &mut envelope[12..])
                .unwrap(),
        )
        .unwrap()
    }

    /// What a link's page reads for `snapshot` with nothing in it to hide, sealed at `level`.
    fn sealed_at(snapshot: &Snapshot, level: Option<&str>) -> serde_json::Value {
        let mut expected = serde_json::to_value(snapshot).unwrap();
        if let Some(level) = level {
            expected["level"] = level.into();
        }
        expected
    }

    fn log(dir: &std::path::Path) -> String {
        fs::read_to_string(dir.join(crate::rooms::LINK_LOG)).unwrap()
    }

    #[test]
    fn a_reply_opens_only_with_its_own_live_links_key_in_its_room() {
        let dir = tempfile::tempdir().unwrap();
        let task = Target {
            kind: Kind::Task,
            id: "demo-1".into(),
        };
        let share = "a".repeat(32);
        let key = live_link(dir.path(), ROOM, &share, task.clone());
        let other = live_link(dir.path(), ROOM, &"b".repeat(32), task.clone());
        let sealed = seal_reply(&key, &serde_json::json!({"text": "  On it  "}));
        let opened = open_reply(dir.path(), ROOM, &share, &sealed).unwrap();
        assert!(opened.0 == task);
        assert_eq!(opened.1, "On it");
        assert_eq!(opened.0.reply_context(), "Reply on the shared task demo-1");
        // Another link's key, another room, an unknown link, or a revoked one: nothing opens.
        let wrong = seal_reply(&other, &serde_json::json!({"text": "On it"}));
        assert!(open_reply(dir.path(), ROOM, &share, &wrong).is_none());
        assert!(open_reply(dir.path(), &"f".repeat(32), &share, &sealed).is_none());
        assert!(open_reply(dir.path(), ROOM, &"c".repeat(32), &sealed).is_none());
        for bad in [
            serde_json::json!({"text": "   "}),
            serde_json::json!({"text": "x".repeat(REPLY_MAX + 1)}),
            serde_json::json!({"text": "hi", "cook": "x"}),
        ] {
            assert!(open_reply(dir.path(), ROOM, &share, &seal_reply(&key, &bad)).is_none());
        }
        let mut saved: Vec<Saved> =
            serde_json::from_slice(&fs::read(dir.path().join(FILE)).unwrap()).unwrap();
        saved[0].publication = Publication::Revoking;
        fs::write(dir.path().join(FILE), serde_json::to_vec(&saved).unwrap()).unwrap();
        assert!(open_reply(dir.path(), ROOM, &share, &sealed).is_none());
    }

    #[test]
    fn seals_who_the_text_mentions_and_keeps_the_table_for_a_refresh() {
        let dir = tempfile::tempdir().unwrap();
        let store = Shares::new(dir.path().into());
        let (room, api, requests) = serve(2, |at, _| {
            if at == 0 {
                reply("201 Created", "")
            } else {
                reply("204 No Content", "")
            }
        });
        let who = crate::item_share_mentions::known(
            serde_json::from_value(serde_json::json!([
                { "name": "Dragon", "agent": "claude" },
                { "name": "Mary", "photo": "https://img.clerk.com/mary" },
                { "name": "Kite", "agent": "codex" },
            ]))
            .unwrap(),
        );
        let (target, mut selected) = item(Kind::Task, "@Dragon, ask @Mary.");
        selected.who = who;
        let link = store
            .create(
                PROJECT,
                &target,
                &selected,
                Visibility::Members,
                false,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let sealed = body(&incoming(&requests))["sealed"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_eq!(
            decrypt(&link, &sealed)["mentions"],
            serde_json::json!([
                { "name": "Dragon", "agent": "claude" },
                {
                    "name": "Mary",
                    "photo": "https://img.clerk.com/mary?width=192&height=192&fit=crop"
                },
            ])
        );
        // The refresh loop's snapshot comes from the tracker, with no table: the link's own is used.
        let (_, changed) = item(Kind::Task, "@Kite took it over.");
        assert!(store
            .refresh(PROJECT, &target, &changed, &[], &room, &api, &|| true)
            .unwrap());
        let put = incoming(&requests);
        assert_eq!(
            decrypt(&link, body(&put)["sealed"].as_str().unwrap())["mentions"],
            serde_json::json!([{ "name": "Kite", "agent": "codex" }])
        );
    }

    #[test]
    fn publishes_only_the_envelope_and_keeps_the_link_key_private_through_restart_and_refresh() {
        let dir = tempfile::tempdir().unwrap();
        let store = Shares::new(dir.path().into());
        let (room, api, requests) = serve(5, |at, _| {
            if at == 0 {
                reply("201 Created", "")
            } else {
                reply("204 No Content", "")
            }
        });
        let (target, selected) = item(Kind::Task, CONTENT);
        let active = &|| true;
        let link = store
            .create(
                PROJECT,
                &target,
                &selected,
                Visibility::Members,
                false,
                &room,
                &api,
                active,
            )
            .unwrap();
        let create = incoming(&requests);
        assert!(create.starts_with(&format!("POST /api/rooms/{ROOM}/shares/")));
        let key = link.url.split_once("#k=").unwrap().1;
        for hidden in [CONTENT, selected.title.as_str(), key, room.key.as_str()] {
            assert!(!create.contains(hidden));
        }
        let sent = body(&create);
        let sealed = sent["sealed"].as_str().unwrap();
        assert_eq!(
            sent,
            serde_json::json!({ "visibility": "members", "sealed": sealed, "level": "none" })
        );
        assert_eq!(decrypt(&link, sealed), sealed_at(&selected, None));
        let permissions = fs::metadata(dir.path().join(FILE)).unwrap().permissions();
        assert_eq!(permissions.mode() & 0o777, 0o600);

        let reopened = Shares::new(dir.path().into());
        assert_eq!(
            reopened.get(PROJECT, &target, &room).unwrap().unwrap().url,
            link.url
        );
        let other = crate::room::new_room(PROJECT, &room.relay, &"a".repeat(32), "org_test", 0);
        assert!(reopened.get(PROJECT, &target, &other).unwrap().is_none());
        let wider = reopened
            .set_visibility(
                PROJECT,
                &target,
                Visibility::Anyone,
                false,
                &|| Ok(selected.clone()),
                &room,
                &api,
                active,
            )
            .unwrap();
        assert_eq!(wider.url, link.url);
        // Sealed for anyone before anyone can open it.
        let put = incoming(&requests);
        assert!(put.starts_with("PUT "));
        assert_eq!(body(&put)["level"], "floor");
        let patch = incoming(&requests);
        assert!(patch.starts_with("PATCH "));
        assert_eq!(body(&patch), serde_json::json!({ "visibility": "anyone" }));
        assert!(!reopened
            .refresh(PROJECT, &target, &selected, &[], &room, &api, active)
            .unwrap());
        let (_, changed) = item(Kind::Task, "new selected text");
        assert!(reopened
            .refresh(PROJECT, &target, &changed, &[], &room, &api, active)
            .unwrap());
        let put = incoming(&requests);
        assert!(put.starts_with("PUT "));
        let sent = body(&put);
        let refreshed = sent["sealed"].as_str().unwrap();
        assert_eq!(
            sent,
            serde_json::json!({ "sealed": refreshed, "level": "floor" })
        );
        assert_ne!(
            B64.decode(sealed).unwrap()[..12],
            B64.decode(refreshed).unwrap()[..12]
        );
        assert_eq!(
            decrypt(&link, refreshed),
            sealed_at(&changed, Some("floor"))
        );
        reopened.revoke(PROJECT, &target, &room, &api).unwrap();
        assert!(incoming(&requests).starts_with("DELETE "));
        assert!(reopened.get(PROJECT, &target, &room).unwrap().is_none());
        reopened.revoke(PROJECT, &target, &room, &api).unwrap();
        let entries = log(dir.path());
        assert_eq!(entries.lines().count(), 3);
        assert!(
            entries.contains("item_create")
                && entries.contains("item_visibility")
                && entries.contains("item_revoke")
        );
        assert!(!entries.contains(key) && !entries.contains(CONTENT) && !entries.contains("#k="));
    }

    #[test]
    fn retries_the_same_create_after_the_relay_landed_it_without_acknowledging_the_request() {
        let dir = tempfile::tempdir().unwrap();
        let mut wire = None;
        let (room, api, requests) = serve(3, move |at, request| match at {
            0 => {
                wire = body(request)["sealed"].as_str().map(str::to_string);
                reply("503 Service Unavailable", "{}")
            }
            1 => reply("409 Conflict", r#"{"error":"share_id_used"}"#),
            _ => reply("200 OK", &serde_json::json!({ "sealed": wire }).to_string()),
        });
        let (target, selected) = item(Kind::Message, CONTENT);
        let first = Shares::new(dir.path().into());
        assert!(first
            .create(
                PROJECT,
                &target,
                &selected,
                Visibility::Anyone,
                false,
                &room,
                &api,
                &|| true
            )
            .is_err());
        assert!(first.get(PROJECT, &target, &room).unwrap().is_none());
        let sent = incoming(&requests);
        let restarted = Shares::new(dir.path().into());
        let (_, changed) = item(Kind::Message, "different text after restart");
        let link = restarted
            .create(
                PROJECT,
                &target,
                &selected,
                Visibility::Anyone,
                false,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let retry = incoming(&requests);
        assert_eq!(sent.lines().next(), retry.lines().next());
        assert_eq!(body(&sent), body(&retry));
        assert!(incoming(&requests).starts_with("GET "));
        assert_eq!(
            decrypt(&link, body(&sent)["sealed"].as_str().unwrap()),
            sealed_at(&selected, Some("floor"))
        );
        assert_eq!(log(dir.path()).lines().count(), 1);
        assert!(restarted.live_items().unwrap().is_empty());
        assert!(!restarted
            .refresh(PROJECT, &target, &changed, &[], &room, &api, &|| true)
            .unwrap());
    }

    #[test]
    fn a_retry_with_another_visibility_text_or_mention_revokes_the_unconfirmed_create_first() {
        let content = format!("{CONTENT} @Dragon");
        let (target, first_text) = item(Kind::Task, &content);
        let (_, mut mentioning) = item(Kind::Task, &content);
        mentioning.who = crate::item_share_mentions::known(
            serde_json::from_value(serde_json::json!([{ "name": "Dragon", "agent": "claude" }]))
                .unwrap(),
        );
        let (_, later_text) = item(Kind::Task, "text the host chose to share later");
        for (snapshot, visibility, wire) in [
            (&first_text, Visibility::Members, "members"),
            (&later_text, Visibility::Anyone, "anyone"),
            (&mentioning, Visibility::Anyone, "anyone"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let (room, api, requests) = serve(4, |at, _| match at {
                0 | 1 => reply("503 Service Unavailable", "{}"),
                2 => reply("204 No Content", ""),
                _ => reply("201 Created", ""),
            });
            let store = Shares::new(dir.path().into());
            let create = |snapshot: &Snapshot, visibility| {
                store.create(
                    PROJECT,
                    &target,
                    snapshot,
                    visibility,
                    false,
                    &room,
                    &api,
                    &|| true,
                )
            };
            assert!(create(&first_text, Visibility::Anyone).is_err());
            let first = incoming(&requests).lines().next().unwrap().to_string();
            // The first POST may have landed: it is taken down before anything else is sent.
            assert!(create(snapshot, visibility).is_err());
            let revoke = incoming(&requests);
            assert_eq!(
                revoke.lines().next().unwrap(),
                first.replacen("POST", "DELETE", 1)
            );
            assert!(store.get(PROJECT, &target, &room).unwrap().is_none());
            let link = create(snapshot, visibility).unwrap();
            assert!(incoming(&requests).starts_with("DELETE "));
            let post = incoming(&requests);
            assert!(post.starts_with("POST ") && !post.starts_with(&first));
            assert_eq!(body(&post)["visibility"], wire);
            assert!(link.visibility == visibility);
            let level = (visibility == Visibility::Anyone).then_some("floor");
            let mut expected = sealed_at(snapshot, level);
            if !snapshot.who.is_empty() {
                expected["mentions"] = serde_json::json!([{ "name": "Dragon", "agent": "claude" }]);
            }
            assert_eq!(
                decrypt(&link, body(&post)["sealed"].as_str().unwrap()),
                expected
            );
            // The same request again is the same link: nothing more is sent.
            assert_eq!(create(snapshot, visibility).unwrap().url, link.url);
            assert!(requests.recv_timeout(Duration::from_millis(200)).is_err());
            assert_eq!(log(dir.path()).lines().count(), 1);
        }
    }

    #[test]
    fn a_lost_revoke_reply_hides_the_link_through_restart_and_retries_without_duplicating_the_log()
    {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(3, |at, _| match at {
            0 => reply("201 Created", ""),
            1 => reply("503 Service Unavailable", "{}"),
            _ => reply("204 No Content", ""),
        });
        let (target, snapshot) = item(Kind::Epic, CONTENT);
        let store = Shares::new(dir.path().into());
        store
            .create(
                PROJECT,
                &target,
                &snapshot,
                Visibility::Anyone,
                false,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let _ = incoming(&requests);
        assert!(store.revoke(PROJECT, &target, &room, &api).is_err());
        let first_delete = incoming(&requests);
        let restarted = Shares::new(dir.path().into());
        let pending = restarted.get(PROJECT, &target, &room).unwrap().unwrap();
        assert!(pending.url.is_empty());
        assert!(pending.pending == Some(LinkPending::Revoke));
        assert!(restarted.live_items().unwrap().is_empty());
        assert!(!restarted
            .refresh(PROJECT, &target, &snapshot, &[], &room, &api, &|| true)
            .unwrap());
        restarted.revoke(PROJECT, &target, &room, &api).unwrap();
        let second_delete = incoming(&requests);
        assert_eq!(first_delete.lines().next(), second_delete.lines().next());
        assert_eq!(log(dir.path()).lines().count(), 2);
    }

    #[test]
    fn a_removed_projects_links_are_revoked_on_the_relay_and_kept_here_until_it_confirms() {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(4, |at, _| match at {
            0 | 1 => reply("201 Created", ""),
            2 => reply("503 Service Unavailable", "{}"),
            // The relay no longer has the room: no link of it is readable.
            _ => reply("404 Not Found", r#"{"error":"not_found"}"#),
        });
        let kept = crate::room::new_room("kept", &room.relay, ROOM, "org_test", 0);
        let (target, snapshot) = item(Kind::Task, CONTENT);
        let store = Shares::new(dir.path().into());
        for (project, room) in [(PROJECT, &room), ("kept", &kept)] {
            store
                .create(
                    project,
                    &target,
                    &snapshot,
                    Visibility::Anyone,
                    false,
                    room,
                    &api,
                    &|| true,
                )
                .unwrap();
            let _ = incoming(&requests);
        }
        let token: Token = Arc::new(|| Ok("host-token".into()));
        assert!(store
            .forget_project(PROJECT, "https://elsewhere.test", &token, "none")
            .is_err());
        assert!(store
            .forget_project(PROJECT, &room.relay, &token, "none")
            .is_err());
        let first = incoming(&requests);
        assert!(first.starts_with(&format!("DELETE /api/rooms/{ROOM}/shares/")));
        assert!(first.contains("Bearer host-token"));
        assert!(Shares::new(dir.path().into())
            .get(PROJECT, &target, &room)
            .unwrap()
            .is_some());
        // At the next launch: an unreadable project list revokes nothing.
        store.forget_removed(|| None, &room.relay, &token).unwrap();
        assert!(requests.recv_timeout(Duration::from_millis(200)).is_err());
        store
            .forget_removed(|| Some(vec!["kept".into()]), &room.relay, &token)
            .unwrap();
        assert_eq!(incoming(&requests).lines().next(), first.lines().next());
        assert!(store.get(PROJECT, &target, &room).unwrap().is_none());
        assert!(store.get("kept", &target, &kept).unwrap().is_some());
        assert_eq!(log(dir.path()).matches("item_revoke").count(), 1);
    }

    #[test]
    fn forgetting_a_project_revokes_links_in_its_own_room_and_in_its_links_room() {
        const LINKS_ROOM: &str = "fedcba9876543210fedcba9876543210";
        let dir = tempfile::tempdir().unwrap();
        let mut refused = false;
        let (own, _, requests) = serve(5, move |_, request| {
            if request.starts_with("POST") {
                reply("201 Created", "")
            } else if request.contains(LINKS_ROOM) {
                // Already deleted with the project's sharing.
                reply("404 Not Found", r#"{"error":"no_room"}"#)
            } else if !std::mem::replace(&mut refused, true) {
                reply("403 Forbidden", r#"{"error":"host_only"}"#)
            } else {
                reply("204 No Content", "")
            }
        });
        let links = crate::room::new_room(PROJECT, &own.relay, LINKS_ROOM, "org_test", 0);
        let token: Token = Arc::new(|| Ok("host-token".into()));
        let store = Shares::new(dir.path().into());
        for (room, kind) in [(&own, Kind::Task), (&links, Kind::Epic)] {
            let (target, snapshot) = item(kind, CONTENT);
            let api = Api::with_token(room, token.clone());
            store
                .create(
                    PROJECT,
                    &target,
                    &snapshot,
                    Visibility::Anyone,
                    false,
                    room,
                    &api,
                    &|| true,
                )
                .unwrap();
            let _ = incoming(&requests);
        }
        // A refusal isn't a confirmation: that link is kept, and the other is still tried.
        assert!(store
            .forget_project(PROJECT, &own.relay, &token, "none")
            .is_err());
        let asked = [incoming(&requests), incoming(&requests)];
        for room in [ROOM, LINKS_ROOM] {
            let revoke = format!("DELETE /api/rooms/{room}/shares/");
            assert!(asked.iter().any(|r| r.starts_with(&revoke)), "{room}");
        }
        assert!(store
            .get(PROJECT, &item(Kind::Task, CONTENT).0, &own)
            .unwrap()
            .is_some());
        assert!(store
            .get(PROJECT, &item(Kind::Epic, CONTENT).0, &links)
            .unwrap()
            .is_none());
        store
            .forget_project(PROJECT, &own.relay, &token, "none")
            .unwrap();
        assert!(incoming(&requests).starts_with(&format!("DELETE /api/rooms/{ROOM}/shares/")));
        assert!(store.load().unwrap().is_empty());
        // Nothing is left to ask the relay for.
        store
            .forget_project(PROJECT, &own.relay, &token, "none")
            .unwrap();
        assert!(requests.recv_timeout(Duration::from_millis(200)).is_err());
    }

    #[test]
    fn a_404_that_isnt_the_relays_own_keeps_the_link_for_the_next_try() {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, _requests) = serve(3, |at, _| {
            match at {
            0 => reply("201 Created", ""),
            1 => "HTTP/1.1 404 Not Found\r\ncontent-type: text/html\r\ncontent-length: 22\r\nconnection: close\r\n\r\n<h1>404 Not Found</h1>".into(),
            _ => reply("404 Not Found", r#"{"error":"not_found"}"#),
        }
        });
        let token: Token = Arc::new(|| Ok("host-token".into()));
        let store = Shares::new(dir.path().into());
        let (target, snapshot) = item(Kind::Task, CONTENT);
        store
            .create(
                PROJECT,
                &target,
                &snapshot,
                Visibility::Anyone,
                false,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        // A proxy's page: the link may still be live, so it is kept.
        assert!(store
            .forget_project(PROJECT, &room.relay, &token, "none")
            .is_err());
        assert!(store.get(PROJECT, &target, &room).unwrap().is_some());
        // The relay's own answer: no such link, so there is nothing left to keep.
        store
            .forget_project(PROJECT, &room.relay, &token, "none")
            .unwrap();
        assert!(store.load().unwrap().is_empty());
    }

    fn message_preview(text: &str) -> Preview {
        let people = crate::redact::People {
            host: Some("Dragon".into()),
            ..Default::default()
        };
        crate::item_share_preview::build(
            "Dragon",
            text,
            people,
            &crate::item_share_ids::Ids::new([], ["yoke"]),
        )
        .unwrap()
    }

    const WORDS: &str = "Mail dana@example.com about the launch. Everything else in this message \
        stays sealed, however long it runs, past the hundred and forty characters a card shows.";

    #[test]
    fn a_message_link_is_made_with_only_its_name_and_redacted_excerpt_in_plain_text() {
        let dir = tempfile::tempdir().unwrap();
        let store = Shares::new(dir.path().into());
        let (room, api, requests) = serve(2, |at, _| {
            if at == 0 {
                reply("201 Created", "")
            } else {
                reply("204 No Content", "")
            }
        });
        let (target, mut message) = item(Kind::Message, WORDS);
        message.title = "Message from Dragon".into();
        message.preview = Some(message_preview(WORDS));
        let link = store
            .create(
                PROJECT,
                &target,
                &message,
                Visibility::Members,
                false,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let create = incoming(&requests);
        let key = link.url.split_once("#k=").unwrap().1;
        for hidden in [key, room.key.as_str(), "dana@example.com", "a card shows"] {
            assert!(
                !create.contains(hidden),
                "{hidden} left the Mac in plain text"
            );
        }
        let sent = body(&create);
        let keys: Vec<&String> = sent.as_object().unwrap().keys().collect();
        assert_eq!(keys, ["level", "preview", "sealed", "visibility"]);
        let excerpt = sent["preview"]["text"].as_str().unwrap();
        assert_eq!(
            sent["preview"],
            serde_json::json!({ "name": "Dragon", "text": excerpt })
        );
        assert!(excerpt.chars().count() <= crate::item_share_preview::TEXT_MAX);
        assert!(
            excerpt.starts_with("Mail [hidden] about the launch."),
            "{excerpt}"
        );
        assert!(excerpt.ends_with('…'));
        // The sealed snapshot is unchanged by it.
        let sealed = sent["sealed"].as_str().unwrap();
        assert_eq!(
            decrypt(&link, sealed),
            serde_json::to_value(&message).unwrap()
        );
        assert!(decrypt(&link, sealed).get("preview").is_none());

        store.revoke(PROJECT, &target, &room, &api).unwrap();
        let id = link
            .url
            .split('/')
            .nth(5)
            .unwrap()
            .split('#')
            .next()
            .unwrap();
        assert!(incoming(&requests).starts_with(&format!("DELETE /api/rooms/{ROOM}/shares/{id} ")));
        assert!(store.get(PROJECT, &target, &room).unwrap().is_none());
    }

    #[test]
    fn a_task_or_epic_link_sends_no_preview() {
        for kind in [Kind::Task, Kind::Epic] {
            let dir = tempfile::tempdir().unwrap();
            let store = Shares::new(dir.path().into());
            let (room, api, requests) = serve(1, |_, _| reply("201 Created", ""));
            let (target, mut snapshot) = item(kind, WORDS);
            snapshot.preview = Some(message_preview(WORDS));
            store
                .create(
                    PROJECT,
                    &target,
                    &snapshot,
                    Visibility::Anyone,
                    false,
                    &room,
                    &api,
                    &|| true,
                )
                .unwrap();
            let sent = body(&incoming(&requests));
            let keys: Vec<&String> = sent.as_object().unwrap().keys().collect();
            assert_eq!(keys, ["level", "sealed", "visibility"]);
        }
    }

    #[test]
    fn a_retried_create_sends_the_same_preview_and_a_changed_one_starts_over() {
        let dir = tempfile::tempdir().unwrap();
        let store = Shares::new(dir.path().into());
        let (room, api, requests) = serve(4, |at, _| match at {
            0 => reply("503 Service Unavailable", "{}"),
            2 => reply("204 No Content", ""),
            _ => reply("201 Created", ""),
        });
        let (target, mut message) = item(Kind::Message, WORDS);
        message.preview = Some(message_preview(WORDS));
        let create = |message: &Snapshot| {
            Shares::new(dir.path().into()).create(
                PROJECT,
                &target,
                message,
                Visibility::Anyone,
                false,
                &room,
                &api,
                &|| true,
            )
        };
        assert!(create(&message).is_err());
        let first = incoming(&requests);
        create(&message).unwrap();
        let retried = incoming(&requests);
        assert_eq!(
            body(&first),
            body(&retried),
            "the retry sends the same bytes"
        );
        drop(store);

        // A pending create whose preview no longer matches is revoked before a new one is made.
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(3, |at, _| match at {
            0 => reply("503 Service Unavailable", "{}"),
            1 => reply("204 No Content", ""),
            _ => reply("201 Created", ""),
        });
        let store = Shares::new(dir.path().into());
        let made = |message: &Snapshot| {
            store.create(
                PROJECT,
                &target,
                message,
                Visibility::Anyone,
                false,
                &room,
                &api,
                &|| true,
            )
        };
        assert!(made(&message).is_err());
        let first = body(&incoming(&requests));
        let mut renamed = message;
        renamed.preview = Some(Preview {
            name: "AP".into(),
            ..renamed.preview.unwrap()
        });
        made(&renamed).unwrap();
        assert!(incoming(&requests).starts_with("DELETE "));
        let again = body(&incoming(&requests));
        assert_eq!(again["preview"]["name"], "AP");
        assert_ne!(first["sealed"], again["sealed"]);
    }

    #[test]
    fn a_lost_visibility_reply_stops_copying_and_refresh_until_confirmed() {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(3, |at, _| match at {
            0 => reply("201 Created", ""),
            1 => reply("503 Service Unavailable", "{}"),
            _ => reply("204 No Content", ""),
        });
        let (target, snapshot) = item(Kind::Task, CONTENT);
        let store = Shares::new(dir.path().into());
        let link = store
            .create(
                PROJECT,
                &target,
                &snapshot,
                Visibility::Members,
                false,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let _ = incoming(&requests);
        assert!(store
            .set_visibility(
                PROJECT,
                &target,
                Visibility::Anyone,
                false,
                &|| Ok(snapshot.clone()),
                &room,
                &api,
                &|| true
            )
            .is_err());
        assert!(incoming(&requests).starts_with("PUT "));
        let restarted = Shares::new(dir.path().into());
        let pending = restarted.get(PROJECT, &target, &room).unwrap().unwrap();
        assert!(pending.url.is_empty());
        assert!(pending.pending == Some(LinkPending::Visibility));
        assert!(restarted.live_items().unwrap().is_empty());
        let (_, changed) = item(Kind::Task, "New snapshot");
        assert!(!restarted
            .refresh(PROJECT, &target, &changed, &[], &room, &api, &|| true)
            .unwrap());
        let restored = restarted
            .set_visibility(
                PROJECT,
                &target,
                Visibility::Members,
                false,
                &|| Err("no tracker".into()),
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        // The widening's PUT may have landed: the link is narrowed again before anything else.
        let patch = incoming(&requests);
        assert!(patch.starts_with("PATCH "));
        assert_eq!(body(&patch), serde_json::json!({ "visibility": "members" }));
        assert_eq!(restored.url, link.url);
        assert!(restored.pending.is_none());
    }

    #[test]
    fn an_id_tombstoned_before_the_create_retry_is_never_redisplayed() {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(3, |at, _| match at {
            0 => reply("503 Service Unavailable", "{}"),
            1 => reply("409 Conflict", r#"{"error":"share_id_used"}"#),
            _ => reply("404 Not Found", r#"{"error":"not_found"}"#),
        });
        let (target, selected) = item(Kind::Task, CONTENT);
        let first = Shares::new(dir.path().into());
        assert!(first
            .create(
                PROJECT,
                &target,
                &selected,
                Visibility::Anyone,
                false,
                &room,
                &api,
                &|| true
            )
            .is_err());
        let initial = incoming(&requests);
        let restarted = Shares::new(dir.path().into());
        assert!(restarted
            .create(
                PROJECT,
                &target,
                &selected,
                Visibility::Anyone,
                false,
                &room,
                &api,
                &|| true
            )
            .is_err());
        assert_eq!(incoming(&requests).lines().next(), initial.lines().next());
        assert!(incoming(&requests).starts_with("GET "));
        assert!(restarted.get(PROJECT, &target, &room).unwrap().is_none());
        assert!(!dir.path().join(crate::rooms::LINK_LOG).exists());
    }

    #[test]
    fn an_unconfirmed_refresh_is_retried_even_if_text_reverted_to_the_last_confirmed_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(3, |at, _| match at {
            0 => reply("201 Created", ""),
            1 => reply("503 Service Unavailable", "{}"),
            _ => reply("204 No Content", ""),
        });
        let (target, snapshot) = item(Kind::Task, CONTENT);
        let (_, changed) = item(Kind::Task, "this might already be at the relay");
        let store = Shares::new(dir.path().into());
        let link = store
            .create(
                PROJECT,
                &target,
                &snapshot,
                Visibility::Anyone,
                false,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let _ = incoming(&requests);
        assert!(store
            .refresh(PROJECT, &target, &changed, &[], &room, &api, &|| true)
            .is_err());
        assert!(incoming(&requests).starts_with("PUT "));
        let restarted = Shares::new(dir.path().into());
        assert!(restarted
            .refresh(PROJECT, &target, &snapshot, &[], &room, &api, &|| true)
            .unwrap());
        let put = incoming(&requests);
        assert!(put.starts_with("PUT "));
        assert_eq!(
            decrypt(&link, body(&put)["sealed"].as_str().unwrap()),
            sealed_at(&snapshot, Some("floor"))
        );
    }

    #[test]
    fn a_stop_during_token_refresh_keeps_the_prepared_link_private_and_prevents_the_post() {
        use std::sync::atomic::{AtomicBool, Ordering::SeqCst};

        let dir = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let room = crate::room::new_room(PROJECT, &base, ROOM, "org_test", 0);
        let stopped = Arc::new(AtomicBool::new(false));
        let during_auth = Arc::clone(&stopped);
        let api = Api::with_token(
            &room,
            Arc::new(move || {
                during_auth.store(true, SeqCst);
                Ok("host-token".into())
            }),
        );
        let (target, snapshot) = item(Kind::Task, CONTENT);
        let store = Shares::new(dir.path().into());
        assert_eq!(
            store
                .create(
                    PROJECT,
                    &target,
                    &snapshot,
                    Visibility::Anyone,
                    false,
                    &room,
                    &api,
                    &|| !stopped.load(SeqCst),
                )
                .err()
                .as_deref(),
            Some(ITEM_SHARE_STOPPED)
        );
        assert_eq!(listener.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
        assert!(store.get(PROJECT, &target, &room).unwrap().is_none());
    }

    /// Every positive of the redaction corpus, and whether the floor hides it.
    fn corpus() -> Vec<(String, Vec<String>, bool)> {
        let corpus: serde_json::Value =
            serde_json::from_str(include_str!("../../test-fixtures/stream-redaction.json"))
                .unwrap();
        corpus["positives"]
            .as_array()
            .unwrap()
            .iter()
            .map(|case| {
                let hidden = case["hidden"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|h| h[1].as_str().unwrap().to_string())
                    .collect();
                let floor = case["floor"].as_bool() == Some(true);
                (case["input"].as_str().unwrap().to_string(), hidden, floor)
            })
            .collect()
    }

    /// Every string in `value`, one per line, as the page could show them.
    fn strings(value: &serde_json::Value) -> String {
        match value {
            serde_json::Value::String(s) => s.clone(),
            serde_json::Value::Array(items) => {
                items.iter().map(strings).collect::<Vec<_>>().join("\n")
            }
            serde_json::Value::Object(fields) => fields
                .iter()
                .map(|(k, v)| format!("{k}\n{}", strings(v)))
                .collect::<Vec<_>>()
                .join("\n"),
            other => other.to_string(),
        }
    }

    /// A `kind` item whose every string field holds the whole corpus, with the corpus's people.
    fn sensitive(kind: Kind) -> (Target, Snapshot) {
        let all: Vec<String> = corpus().into_iter().map(|(input, _, _)| input).collect();
        let words = all.join("\n");
        let (target, mut snapshot) = item(kind, &format!("{words}\n@otter and @dana-example"));
        snapshot.title = words.clone();
        snapshot.host = Some("Hollis Quent".into());
        snapshot.names = [
            "Dana Example",
            "Rowan Fakename",
            "Maple Testperson",
            "Zoë Smith",
        ]
        .map(String::from)
        .to_vec();
        snapshot.who = vec![
            Mention {
                name: "otter".into(),
                agent: Some("claude".into()),
                photo: None,
            },
            Mention {
                name: "dana-example".into(),
                agent: None,
                photo: Some("https://img.clerk.com/dana".into()),
            },
        ];
        snapshot.more = More {
            project: Some(words.clone()),
            size: Some(words.clone()),
            risk: Some(words.clone()),
            labels: all.clone(),
            refs: all
                .iter()
                .map(|input| Ref {
                    id: "yoke-1".into(),
                    epic: false,
                    status: "backlog",
                    needs_you: false,
                    priority: Some(1),
                    size: Some(input.clone()),
                })
                .collect(),
            ..More::default()
        };
        (target, snapshot)
    }

    fn sealed_link(
        kind: Kind,
        visibility: Visibility,
        hide: bool,
    ) -> (serde_json::Value, serde_json::Value) {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(1, |_, _| reply("201 Created", ""));
        let (target, snapshot) = sensitive(kind);
        let link = Shares::new(dir.path().into())
            .create(
                PROJECT,
                &target,
                &snapshot,
                visibility,
                hide,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let sent = body(&incoming(&requests));
        (decrypt(&link, sent["sealed"].as_str().unwrap()), sent)
    }

    #[test]
    fn a_link_for_anyone_seals_none_of_what_its_level_hides_and_members_get_it_all() {
        for kind in [Kind::Task, Kind::Message, Kind::Epic] {
            for hide in [true, false] {
                let (page, sent) = sealed_link(kind, Visibility::Anyone, hide);
                let level = if hide { "full" } else { "floor" };
                assert_eq!(page["level"], level);
                assert_eq!(sent["level"], level);
                let shown = strings(&page);
                for (input, hidden, floor) in corpus() {
                    if !hide && !floor {
                        continue;
                    }
                    for original in hidden {
                        assert!(
                            !shown.contains(&original),
                            "{level} sealed {original:?} from {input:?}"
                        );
                    }
                }
                // Under Full a person's pill and photo go with their name; an agent's stays.
                let mentions = page["mentions"].as_array().unwrap();
                let names: Vec<&str> = mentions
                    .iter()
                    .map(|m| m["name"].as_str().unwrap())
                    .collect();
                if hide {
                    assert_eq!(names, ["otter"]);
                    assert!(!shown.contains("img.clerk.com"));
                } else {
                    assert_eq!(names, ["otter", "dana-example"]);
                }
            }
            let (page, sent) = sealed_link(kind, Visibility::Members, true);
            assert_eq!(sent["level"], "none");
            assert!(page.get("level").is_none());
            let (_, snapshot) = sensitive(kind);
            let mut expected = serde_json::to_value(&snapshot).unwrap();
            expected["mentions"] = serde_json::to_value(&snapshot.who).unwrap();
            assert_eq!(page, expected);
        }
    }

    /// A `kind` item that names its epic, a sibling task, a task it has no mark for, and two PRs.
    fn with_ids(kind: Kind) -> (Target, Snapshot) {
        let id = if kind == Kind::Message {
            "01MAB"
        } else {
            "yoke-0cajl.5"
        };
        let text = "Follows task-0cajl.1 under epic-0cajl; see yoke-squ.16, PR #1979 and yoke-is/yoke#2241.";
        let (_, mut snapshot) = item(kind, text);
        snapshot.id = id.into();
        snapshot.title = "Done in yoke-0cajl.1".into();
        let mark = |id: &str, epic| Ref {
            id: id.into(),
            epic,
            status: "in_progress",
            needs_you: false,
            priority: Some(2),
            size: Some("S".into()),
        };
        snapshot.more.refs = vec![mark("yoke-0cajl.1", false), mark("yoke-0cajl", true)];
        snapshot.more.id_prefixes = vec!["yoke".into()];
        if kind == Kind::Task {
            snapshot.more.parent = Some("yoke-0cajl".into());
        }
        if kind == Kind::Epic {
            snapshot.more.children = vec!["yoke-0cajl.1".into()];
        }
        (
            Target {
                kind,
                id: id.into(),
            },
            snapshot,
        )
    }

    #[test]
    fn a_message_naming_an_id_with_no_pill_seals_none_of_it() {
        let (target, mut snapshot) = item(Kind::Message, "Ask about yoke-zo7py, PR 12.");
        snapshot.more.id_prefixes = vec!["yoke".into()];
        let redaction = redaction(Visibility::Anyone, true, &None, &[], &[]);
        let (bytes, _) = snapshot_bytes(&target, &snapshot, &[], &redaction).unwrap();
        let page: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(page["text"], "Ask about task-•••, PR •••.");
    }

    #[test]
    fn with_the_tracker_unread_an_id_shaped_word_is_still_hidden() {
        // No pills and no prefixes: what a message gets when its project's tasks can't be read.
        let (target, snapshot) = item(
            Kind::Message,
            "Ask about non-blocking-yoke-zo7py and #1979.",
        );
        let redaction = redaction(Visibility::Anyone, true, &None, &[], &[]);
        let (bytes, _) = snapshot_bytes(&target, &snapshot, &[], &redaction).unwrap();
        let page: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(page["text"], "Ask about task-••• and #•••.");
    }

    #[test]
    fn a_hidden_item_is_found_by_its_link_only_in_its_own_room() {
        let dir = tempfile::tempdir().unwrap();
        let target = Target {
            kind: Kind::Task,
            id: "yoke-0cajl.5".into(),
        };
        live_link(dir.path(), "room-1", "share-1", target.clone());
        let found = shared_in(dir.path(), "room-1", "share-1").unwrap();
        assert_eq!(
            (found.0.as_str(), found.1.id.as_str()),
            ("P", "yoke-0cajl.5")
        );
        assert!(shared_in(dir.path(), "room-2", "share-1").is_none());
        assert!(shared_in(dir.path(), "room-1", "share-2").is_none());
    }

    #[test]
    fn hide_sensitive_data_seals_task_epic_and_pr_numbers_as_aliases_and_masks() {
        for kind in [Kind::Task, Kind::Epic, Kind::Message] {
            let (target, snapshot) = with_ids(kind);
            let seal = |visibility, hide| {
                let redaction = redaction(visibility, hide, &None, &[], &[]);
                let (bytes, _) = snapshot_bytes(&target, &snapshot, &[], &redaction).unwrap();
                serde_json::from_slice::<serde_json::Value>(&bytes).unwrap()
            };
            let page = seal(Visibility::Anyone, true);
            let shown = strings(&page);
            for real in ["0cajl", "squ", "1979", "2241"] {
                assert!(
                    !shown.contains(real),
                    "{} sealed {real:?}: {shown}",
                    page["kind"]
                );
            }
            // Aliases go in order: the item itself, its epic, its tasks, then the marks it names.
            let (sibling, epic) = match kind {
                Kind::Task => ("hidden-3", "hidden-2"),
                Kind::Epic => ("hidden-2", "hidden-3"),
                Kind::Message => ("hidden-1", "hidden-2"),
            };
            assert_eq!(
                page["text"],
                format!(
                    "Follows {sibling} under {epic}; see task-•••, PR #••• and yoke-is/yoke#•••."
                )
            );
            assert_eq!(page["title"], "Done in task-•••");
            let refs = page["refs"].as_array().unwrap();
            assert_eq!(
                (refs[0]["id"].as_str(), refs[1]["id"].as_str()),
                (Some(sibling), Some(epic))
            );
            assert_eq!(refs[0]["status"], "in_progress");
            assert_eq!(refs[0]["priority"], 2);
            assert_eq!(refs[1]["epic"], true);
            match kind {
                Kind::Message => assert_eq!(page["id"], "01MAB"),
                _ => assert_eq!(page["id"], "hidden-1"),
            }
            if kind == Kind::Task {
                assert_eq!(page["parent"], epic);
            }
            if kind == Kind::Epic {
                assert_eq!(page["children"], serde_json::json!([sibling]));
            }
            // Without Hide, and for members, the ids and numbers stay as the app shows them.
            for (visibility, hide) in [(Visibility::Anyone, false), (Visibility::Members, true)] {
                let shown = strings(&seal(visibility, hide));
                for real in [
                    "task-0cajl.1",
                    "yoke-0cajl",
                    "PR #1979",
                    "yoke-is/yoke#2241",
                ] {
                    assert!(shown.contains(real), "hide {hide} lost {real:?}");
                }
            }
        }
    }

    #[test]
    fn widening_or_hiding_more_seals_first_and_narrowing_or_hiding_less_patches_first() {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(7, |at, _| match at {
            0 => reply("201 Created", ""),
            _ => reply("204 No Content", ""),
        });
        let (target, snapshot) = sensitive(Kind::Task);
        let store = Shares::new(dir.path().into());
        let link = store
            .create(
                PROJECT,
                &target,
                &snapshot,
                Visibility::Members,
                true,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        assert_eq!(body(&incoming(&requests))["level"], "none");
        let change = |visibility, hide| {
            store
                .set_visibility(
                    PROJECT,
                    &target,
                    visibility,
                    hide,
                    &|| Ok(snapshot.clone()),
                    &room,
                    &api,
                    &|| true,
                )
                .unwrap()
        };
        let next = || {
            let request = incoming(&requests);
            let method = request.split(' ').next().unwrap().to_string();
            (method, body(&request))
        };
        // Members to anyone, hidden: the hidden snapshot is at the relay before anyone may read it.
        assert!(change(Visibility::Anyone, true).hide);
        let (method, put) = next();
        assert_eq!((method.as_str(), &put["level"]), ("PUT", &"full".into()));
        assert!(!strings(&decrypt(&link, put["sealed"].as_str().unwrap())).contains("Dana"));
        assert_eq!(
            next(),
            (
                "PATCH".into(),
                serde_json::json!({ "visibility": "anyone" })
            )
        );
        // Hiding less for anyone: only the floor, sealed again; nothing to narrow.
        assert!(!change(Visibility::Anyone, false).hide);
        let (method, put) = next();
        assert_eq!((method.as_str(), &put["level"]), ("PUT", &"floor".into()));
        // Anyone to members: narrowed first, then the members' text.
        change(Visibility::Members, false);
        assert_eq!(
            next(),
            (
                "PATCH".into(),
                serde_json::json!({ "visibility": "members" })
            )
        );
        let (method, put) = next();
        assert_eq!((method.as_str(), &put["level"]), ("PUT", &"none".into()));
        assert!(strings(&decrypt(&link, put["sealed"].as_str().unwrap())).contains("Dana Example"));
        // Hide changes nothing for members: nothing is sent.
        assert!(change(Visibility::Members, true).hide);
        assert!(requests.recv_timeout(Duration::from_millis(200)).is_err());
        let entries = log(dir.path());
        assert_eq!(entries.matches("item_visibility").count(), 2);
        assert_eq!(entries.matches("item_hide").count(), 1);
    }

    #[test]
    fn a_link_made_before_hide_sensitive_data_is_sealed_again_at_the_floor_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(1, |_, _| reply("204 No Content", ""));
        let (target, mut snapshot) = item(Kind::Task, "Deploy with ghp_AAAAAAAAAAAAAAAAAAAAAAAA");
        target.id.clone_into(&mut snapshot.id);
        let key = live_link(dir.path(), &room.room, &"c".repeat(32), target.clone());
        // As an older Mac saved it: for anyone, no Hide, its digest over the text as it was.
        let mut saved: Vec<serde_json::Value> =
            serde_json::from_slice(&fs::read(dir.path().join(FILE)).unwrap()).unwrap();
        for share in &mut saved {
            share.as_object_mut().unwrap().remove("hide");
            share["project"] = PROJECT.into();
            share["relay"] = room.relay.trim_end_matches('/').into();
        }
        fs::write(dir.path().join(FILE), serde_json::to_vec(&saved).unwrap()).unwrap();
        let store = Shares::new(dir.path().into());
        assert!(store
            .refresh(PROJECT, &target, &snapshot, &[], &room, &api, &|| true)
            .unwrap());
        let put = body(&incoming(&requests));
        assert_eq!(put["level"], "floor");
        let link = LinkView {
            url: format!("x#k={}", B64.encode(&key)),
            visibility: Visibility::Anyone,
            hide: false,
            pending: None,
            made_before: false,
            ids_shown: false,
        };
        let page = decrypt(&link, put["sealed"].as_str().unwrap());
        assert!(!strings(&page).contains("ghp_"), "{page}");
        let view = store.get(PROJECT, &target, &room).unwrap().unwrap();
        assert!(!view.hide && !view.made_before);
        assert!(store.made_before().unwrap().is_empty());
    }

    /// Links saved by an older Mac, as `live_link` writes them: for anyone, never redacted.
    fn older_links(dir: &std::path::Path, room: &Room, targets: &[(Target, Visibility)]) {
        for (n, (target, _)) in targets.iter().enumerate() {
            live_link(dir, &room.room, &format!("{n:032}"), target.clone());
        }
        let mut saved: Vec<serde_json::Value> =
            serde_json::from_slice(&fs::read(dir.join(FILE)).unwrap()).unwrap();
        for (share, (_, visibility)) in saved.iter_mut().zip(targets) {
            for field in ["hide", "redacted"] {
                share.as_object_mut().unwrap().remove(field);
            }
            share["project"] = PROJECT.into();
            share["relay"] = room.relay.trim_end_matches('/').into();
            share["visibility"] = serde_json::to_value(visibility).unwrap();
        }
        fs::write(dir.join(FILE), serde_json::to_vec(&saved).unwrap()).unwrap();
    }

    /// The relay takes a link for anyone only with the level it was redacted at, which a Mac
    /// from before Hide sensitive data never sent: it kept the refused link as pending.
    #[test]
    fn a_link_the_relay_refused_an_older_mac_is_made_afresh_hidden() {
        const TEXT: &str = "Deploy with ghp_AAAAAAAAAAAAAAAAAAAAAAAA";
        for kind in [Kind::Message, Kind::Task] {
            for hide in [true, false] {
                let dir = tempfile::tempdir().unwrap();
                let (room, api, requests) = serve(2, |at, _| match at {
                    0 => reply("204 No Content", ""),
                    _ => reply("201 Created", ""),
                });
                let (target, mut snapshot) = item(kind, TEXT);
                if kind == Kind::Message {
                    snapshot.preview = Some(message_preview(TEXT));
                }
                older_links(dir.path(), &room, &[(target.clone(), Visibility::Anyone)]);
                let mut saved: serde_json::Value =
                    serde_json::from_slice(&fs::read(dir.path().join(FILE)).unwrap()).unwrap();
                // What it sealed: the item as it was, nothing hidden and no level said.
                let unhidden = redaction(Visibility::Members, false, &None, &[], &[]);
                let (plain, _) = snapshot_bytes(&target, &snapshot, &[], &unhidden).unwrap();
                saved[0]["digest"] = fingerprint(&plain).into();
                saved[0]["publication"] =
                    serde_json::json!({ "status": "pending", "sealed": "b2xkZXI" });
                fs::write(dir.path().join(FILE), saved.to_string()).unwrap();

                let store = Shares::new(dir.path().into());
                assert!(store.get(PROJECT, &target, &room).unwrap().is_none());
                let link = store
                    .create(
                        PROJECT,
                        &target,
                        &snapshot,
                        Visibility::Anyone,
                        hide,
                        &room,
                        &api,
                        &|| true,
                    )
                    .unwrap();
                let old = "0".repeat(32);
                let revoked = incoming(&requests);
                assert!(revoked.starts_with("DELETE "), "{revoked}");
                assert!(revoked.contains(&old), "{revoked}");
                let made = incoming(&requests);
                assert!(made.starts_with("POST "), "{made}");
                assert!(!made.contains(&old), "the refused id is not used again");
                assert_eq!(body(&made)["level"], if hide { "full" } else { "floor" });
                let page = decrypt(&link, body(&made)["sealed"].as_str().unwrap());
                assert!(!strings(&page).contains("ghp_"), "{page}");
                assert!(link.pending.is_none() && !link.made_before);
                let kept = store.get(PROJECT, &target, &room).unwrap().unwrap();
                assert_eq!(kept.url, link.url);
                let saved: serde_json::Value =
                    serde_json::from_slice(&fs::read(dir.path().join(FILE)).unwrap()).unwrap();
                assert_eq!(saved.as_array().unwrap().len(), 1);
                assert_eq!(saved[0]["publication"]["status"], "live");
                assert_ne!(saved[0]["id"], old);
            }
        }
    }

    #[test]
    fn older_links_for_anyone_that_still_show_their_text_are_listed_and_none_is_revoked() {
        let dir = tempfile::tempdir().unwrap();
        let (room, _api, requests) = serve(0, |_, _| reply("204 No Content", ""));
        let message = item(Kind::Message, CONTENT).0;
        let task = item(Kind::Task, CONTENT).0;
        let members = Target {
            kind: Kind::Message,
            id: "01MEMBERS0000000000000000A".into(),
        };
        older_links(
            dir.path(),
            &room,
            &[
                (message.clone(), Visibility::Anyone),
                (task.clone(), Visibility::Anyone),
                (members.clone(), Visibility::Members),
            ],
        );
        let store = Shares::new(dir.path().into());
        let listed: Vec<_> = store
            .made_before()
            .unwrap()
            .into_iter()
            .map(|l| (l.project, l.target))
            .collect();
        assert!(listed == [(PROJECT.into(), message.clone()), (PROJECT.into(), task)]);
        assert!(
            store
                .get(PROJECT, &message, &room)
                .unwrap()
                .unwrap()
                .made_before
        );
        assert!(
            !store
                .get(PROJECT, &members, &room)
                .unwrap()
                .unwrap()
                .made_before
        );
        // Listing and reading send nothing and keep every link.
        assert!(requests.recv_timeout(Duration::from_millis(200)).is_err());
        assert_eq!(store.made_before().unwrap().len(), 2);
    }

    #[test]
    fn an_older_task_link_resealed_by_a_refresh_leaves_the_list() {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(1, |_, _| reply("204 No Content", ""));
        let (target, snapshot) = item(Kind::Task, CONTENT);
        older_links(dir.path(), &room, &[(target.clone(), Visibility::Anyone)]);
        let store = Shares::new(dir.path().into());
        assert!(
            store
                .get(PROJECT, &target, &room)
                .unwrap()
                .unwrap()
                .made_before
        );
        assert!(store
            .refresh(PROJECT, &target, &snapshot, &[], &room, &api, &|| true)
            .unwrap());
        assert_eq!(body(&incoming(&requests))["level"], "floor");
        assert!(store.made_before().unwrap().is_empty());
        assert!(
            !store
                .get(PROJECT, &target, &room)
                .unwrap()
                .unwrap()
                .made_before
        );
    }

    /// Links for anyone sealed with Hide sensitive data on by a Mac from before Hide hid ids.
    fn hidden_before_ids(dir: &std::path::Path, room: &Room, targets: &[Target]) {
        let older: Vec<_> = targets
            .iter()
            .map(|t| (t.clone(), Visibility::Anyone))
            .collect();
        older_links(dir, room, &older);
        let mut saved: Vec<serde_json::Value> =
            serde_json::from_slice(&fs::read(dir.join(FILE)).unwrap()).unwrap();
        for share in &mut saved {
            share.as_object_mut().unwrap().remove("ids_hidden");
            share["hide"] = true.into();
            share["redacted"] = true.into();
        }
        fs::write(dir.join(FILE), serde_json::to_vec(&saved).unwrap()).unwrap();
    }

    #[test]
    fn a_message_link_hidden_before_ids_were_is_listed_and_made_again_for_the_same_audience() {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(2, |at, _| match at {
            0 => reply("204 No Content", ""),
            _ => reply("201 Created", ""),
        });
        let (message, snapshot) = item(Kind::Message, CONTENT);
        let task = item(Kind::Task, CONTENT).0;
        hidden_before_ids(dir.path(), &room, &[message.clone(), task.clone()]);
        let store = Shares::new(dir.path().into());
        // A task's link is sealed again by the refresh loop, so only the message's is listed.
        let listed: Vec<_> = store
            .made_before()
            .unwrap()
            .into_iter()
            .map(|l| (l.target, l.ids_shown))
            .collect();
        assert!(listed == [(message.clone(), true)]);
        let view = store.get(PROJECT, &message, &room).unwrap().unwrap();
        assert!(view.ids_shown && !view.made_before && view.hide);
        assert!(!store.get(PROJECT, &task, &room).unwrap().unwrap().ids_shown);
        assert!(store
            .needs_new_link(PROJECT, &message, Visibility::Anyone, true, &room)
            .unwrap());
        // Narrowed to members, its page shows the ids only to the people they are theirs.
        assert!(!store
            .needs_new_link(PROJECT, &message, Visibility::Members, true, &room)
            .unwrap());
        assert!(!store
            .needs_new_link(PROJECT, &task, Visibility::Anyone, true, &room)
            .unwrap());
        // Listing and reading send nothing.
        assert!(requests.recv_timeout(Duration::from_millis(200)).is_err());

        // Made again: the new link sealed with ids hidden is published, then the old one revoked.
        let link = store
            .replace(
                PROJECT,
                &message,
                &snapshot,
                Visibility::Anyone,
                true,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let post = incoming(&requests);
        assert!(post.starts_with("POST "), "{post}");
        assert_eq!(body(&post)["level"], "full");
        let delete = incoming(&requests);
        assert!(
            delete.starts_with(&format!(
                "DELETE /api/rooms/{}/shares/{:032} ",
                room.room, 0
            )),
            "{delete}"
        );
        assert!(!link.ids_shown);
        assert!(store.made_before().unwrap().is_empty());
        assert!(!store
            .needs_new_link(PROJECT, &message, Visibility::Anyone, true, &room)
            .unwrap());
    }

    #[test]
    fn a_link_made_again_that_fails_to_publish_leaves_the_old_one_working() {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(4, |at, _| match at {
            0 => reply("500 Internal Server Error", "{}"),
            1 | 3 => reply("204 No Content", ""),
            _ => reply("201 Created", ""),
        });
        let (message, snapshot) = item(Kind::Message, CONTENT);
        hidden_before_ids(dir.path(), &room, std::slice::from_ref(&message));
        let store = Shares::new(dir.path().into());
        let old = store.get(PROJECT, &message, &room).unwrap().unwrap();
        let replace = || {
            store.replace(
                PROJECT,
                &message,
                &snapshot,
                Visibility::Anyone,
                true,
                &room,
                &api,
                &|| true,
            )
        };
        assert!(replace().is_err());
        let failed = incoming(&requests);
        assert!(failed.starts_with("POST "), "{failed}");
        // Nothing was revoked: the old link is still the one shown, and still listed.
        assert!(requests.recv_timeout(Duration::from_millis(200)).is_err());
        let still = store.get(PROJECT, &message, &room).unwrap().unwrap();
        assert_eq!(still.url, old.url);
        assert!(still.ids_shown);
        assert_eq!(store.made_before().unwrap().len(), 1);

        // Tried again: the earlier attempt's id is revoked in case it landed, then the new link
        // is published, and only then the old one revoked.
        let link = replace().unwrap();
        let failed_path = failed.split_whitespace().nth(1).unwrap();
        let earlier = incoming(&requests);
        assert!(
            earlier.starts_with(&format!("DELETE {failed_path} ")),
            "{earlier}"
        );
        let post = incoming(&requests);
        assert!(post.starts_with("POST "), "{post}");
        let delete = incoming(&requests);
        assert!(
            delete.starts_with(&format!(
                "DELETE /api/rooms/{}/shares/{:032} ",
                room.room, 0
            )),
            "{delete}"
        );
        assert_ne!(link.url, old.url);
        assert!(!link.ids_shown);
        assert!(store.made_before().unwrap().is_empty());
    }

    #[test]
    fn an_old_link_the_relay_did_not_revoke_is_revoked_later_and_listed_until_then() {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(3, |at, _| match at {
            0 => reply("201 Created", ""),
            1 => reply("500 Internal Server Error", "{}"),
            _ => reply("204 No Content", ""),
        });
        let (message, snapshot) = item(Kind::Message, CONTENT);
        hidden_before_ids(dir.path(), &room, std::slice::from_ref(&message));
        let store = Shares::new(dir.path().into());
        let Err(error) = store.replace(
            PROJECT,
            &message,
            &snapshot,
            Visibility::Anyone,
            true,
            &room,
            &api,
            &|| true,
        ) else {
            panic!("the old link's revoke failed, so the replace says so");
        };
        assert_eq!(
            error,
            "The new link works, but the old one couldn't be revoked yet. Try again to revoke it."
        );
        assert!(incoming(&requests).starts_with("POST "));
        assert!(incoming(&requests).starts_with("DELETE "));
        // The new link is the one shown; the old one may still show ids, so it stays listed.
        assert!(
            store
                .get(PROJECT, &message, &room)
                .unwrap()
                .unwrap()
                .ids_shown
        );
        assert_eq!(store.made_before().unwrap().len(), 1);
        store
            .finish_replaced(PROJECT, &message, &room, &api)
            .unwrap();
        let delete = incoming(&requests);
        assert!(
            delete.starts_with(&format!(
                "DELETE /api/rooms/{}/shares/{:032} ",
                room.room, 0
            )),
            "{delete}"
        );
        assert!(
            !store
                .get(PROJECT, &message, &room)
                .unwrap()
                .unwrap()
                .ids_shown
        );
        assert!(store.made_before().unwrap().is_empty());
    }

    #[test]
    fn a_new_link_after_an_interrupted_revoke_revokes_the_link_the_old_one_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(6, |at, _| match at {
            0 | 5 => reply("201 Created", ""),
            1 | 2 => reply("500 Internal Server Error", "{}"),
            _ => reply("204 No Content", ""),
        });
        let (message, snapshot) = item(Kind::Message, CONTENT);
        hidden_before_ids(dir.path(), &room, std::slice::from_ref(&message));
        let store = Shares::new(dir.path().into());
        // Made again, but the relay doesn't confirm the first link revoked.
        assert!(store
            .replace(
                PROJECT,
                &message,
                &snapshot,
                Visibility::Anyone,
                true,
                &room,
                &api,
                &|| true,
            )
            .is_err());
        let replacement = incoming(&requests);
        assert!(replacement.starts_with("POST "), "{replacement}");
        let replacement = replacement.split_whitespace().nth(1).unwrap().to_owned();
        assert!(incoming(&requests).starts_with("DELETE "));
        // Revoke is interrupted at that first link's DELETE.
        assert!(store.revoke(PROJECT, &message, &room, &api).is_err());
        let first = format!("DELETE /api/rooms/{}/shares/{:032} ", room.room, 0);
        assert!(incoming(&requests).starts_with(&first));

        // A new link finishes that revoke: the first link, then its replacement, then the new one.
        let link = store
            .create(
                PROJECT,
                &message,
                &snapshot,
                Visibility::Anyone,
                true,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let delete = incoming(&requests);
        assert!(delete.starts_with(&first), "{delete}");
        let delete = incoming(&requests);
        assert!(
            delete.starts_with(&format!("DELETE {replacement} ")),
            "{delete}"
        );
        assert!(incoming(&requests).starts_with("POST "));
        assert!(!link.ids_shown);
        assert!(store.made_before().unwrap().is_empty());
    }

    #[test]
    fn a_message_link_made_now_or_without_hide_never_says_it_shows_ids() {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(1, |_, _| reply("201 Created", ""));
        let (target, snapshot) = item(Kind::Message, CONTENT);
        let unhidden = Target {
            kind: Kind::Message,
            id: "01UNHIDDEN000000000000000A".into(),
        };
        // Sealed at the floor by a Mac from before ids were hidden: ids were never meant hidden.
        hidden_before_ids(dir.path(), &room, std::slice::from_ref(&unhidden));
        let mut saved: Vec<serde_json::Value> =
            serde_json::from_slice(&fs::read(dir.path().join(FILE)).unwrap()).unwrap();
        saved[0]["hide"] = false.into();
        fs::write(dir.path().join(FILE), serde_json::to_vec(&saved).unwrap()).unwrap();
        let store = Shares::new(dir.path().into());
        let link = store
            .create(
                PROJECT,
                &target,
                &snapshot,
                Visibility::Anyone,
                true,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let _ = incoming(&requests);
        assert!(!link.ids_shown);
        assert!(
            !store
                .get(PROJECT, &unhidden, &room)
                .unwrap()
                .unwrap()
                .ids_shown
        );
        assert!(store.made_before().unwrap().is_empty());
        assert!(!store
            .needs_new_link(PROJECT, &target, Visibility::Anyone, true, &room)
            .unwrap());
    }

    #[test]
    fn a_new_link_is_never_made_before() {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(1, |_, _| reply("201 Created", ""));
        let (target, snapshot) = item(Kind::Message, CONTENT);
        let store = Shares::new(dir.path().into());
        let link = store
            .create(
                PROJECT,
                &target,
                &snapshot,
                Visibility::Anyone,
                false,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let _ = incoming(&requests);
        assert!(!link.made_before);
        assert!(store.made_before().unwrap().is_empty());
    }

    #[test]
    fn an_older_link_whose_revoke_failed_stays_listed_to_try_again() {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(2, |at, _| match at {
            0 => reply("500 Internal Server Error", ""),
            _ => reply("204 No Content", ""),
        });
        let message = item(Kind::Message, CONTENT).0;
        older_links(dir.path(), &room, &[(message.clone(), Visibility::Anyone)]);
        let store = Shares::new(dir.path().into());
        assert!(store.revoke(PROJECT, &message, &room, &api).is_err());
        let _ = incoming(&requests);
        let listed: Vec<_> = store
            .made_before()
            .unwrap()
            .into_iter()
            .map(|l| l.target)
            .collect();
        assert!(listed == [message.clone()]);
        store.revoke(PROJECT, &message, &room, &api).unwrap();
        let _ = incoming(&requests);
        assert!(store.made_before().unwrap().is_empty());
    }

    #[test]
    fn a_new_link_keeps_an_older_one_in_an_earlier_room_listed() {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(1, |_, _| reply("201 Created", ""));
        let (target, snapshot) = item(Kind::Task, CONTENT);
        let mut earlier = room.clone();
        earlier.room = "earlier-room".into();
        earlier.relay = "https://relay-staging.yoke.is".into();
        older_links(
            dir.path(),
            &earlier,
            &[(target.clone(), Visibility::Anyone)],
        );
        let store = Shares::new(dir.path().into());
        store
            .create(
                PROJECT,
                &target,
                &snapshot,
                Visibility::Anyone,
                false,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let _ = incoming(&requests);
        // The earlier room still serves its original text until the host revokes it there.
        let listed: Vec<_> = store
            .made_before()
            .unwrap()
            .into_iter()
            .map(|l| l.target)
            .collect();
        assert!(listed == [target]);
    }

    #[test]
    fn a_message_link_is_made_again_to_widen_or_change_hide_and_only_narrowed_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(2, |at, _| match at {
            0 => reply("201 Created", ""),
            _ => reply("204 No Content", ""),
        });
        let (target, snapshot) = item(Kind::Message, CONTENT);
        let store = Shares::new(dir.path().into());
        store
            .create(
                PROJECT,
                &target,
                &snapshot,
                Visibility::Anyone,
                true,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let _ = incoming(&requests);
        for (visibility, hide, again) in [
            (Visibility::Anyone, false, true),
            (Visibility::Anyone, true, false),
            (Visibility::Members, true, false),
        ] {
            assert_eq!(
                store
                    .needs_new_link(PROJECT, &target, visibility, hide, &room)
                    .unwrap(),
                again
            );
        }
        assert_eq!(
            store
                .set_visibility(
                    PROJECT,
                    &target,
                    Visibility::Anyone,
                    false,
                    &|| Err("no tracker".into()),
                    &room,
                    &api,
                    &|| true
                )
                .err()
                .as_deref(),
            Some(NEW_LINK)
        );
        let narrowed = store
            .set_visibility(
                PROJECT,
                &target,
                Visibility::Members,
                true,
                &|| Err("no tracker".into()),
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        assert!(narrowed.visibility == Visibility::Members);
        assert!(incoming(&requests).starts_with("PATCH "));
        assert!(store
            .needs_new_link(PROJECT, &target, Visibility::Anyone, true, &room)
            .unwrap());
    }

    #[test]
    fn a_link_narrows_even_when_the_tracker_cant_be_read_and_is_sealed_again_later() {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(4, |at, _| match at {
            0 => reply("201 Created", ""),
            _ => reply("204 No Content", ""),
        });
        let (target, snapshot) = sensitive(Kind::Task);
        let store = Shares::new(dir.path().into());
        let link = store
            .create(
                PROJECT,
                &target,
                &snapshot,
                Visibility::Anyone,
                false,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let _ = incoming(&requests);
        let unreadable = || -> Result<Snapshot, String> { Err("tracker unavailable".into()) };
        // Hiding more can't go ahead without the words: nothing is sent and nothing is pending.
        let err = store.set_visibility(
            PROJECT,
            &target,
            Visibility::Anyone,
            true,
            &unreadable,
            &room,
            &api,
            &|| true,
        );
        assert!(err.is_err());
        assert!(requests.recv_timeout(Duration::from_millis(200)).is_err());
        assert!(store
            .get(PROJECT, &target, &room)
            .unwrap()
            .unwrap()
            .pending
            .is_none());
        // Narrowing goes through on the PATCH alone; the relay keeps the hidden text meanwhile.
        let narrowed = store
            .set_visibility(
                PROJECT,
                &target,
                Visibility::Members,
                true,
                &unreadable,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        assert!(narrowed.visibility == Visibility::Members);
        assert_eq!(
            incoming(&requests).split(' ').next(),
            Some("PATCH"),
            "only the PATCH was sent"
        );
        assert!(requests.recv_timeout(Duration::from_millis(200)).is_err());
        // The next pass of the refresh loop seals it for members, as it is.
        assert!(store
            .refresh(PROJECT, &target, &snapshot, &[], &room, &api, &|| true)
            .unwrap());
        let put = body(&incoming(&requests));
        assert_eq!(put["level"], "none");
        assert!(strings(&decrypt(&link, put["sealed"].as_str().unwrap())).contains("Dana Example"));
    }

    #[test]
    fn someone_who_joined_after_the_link_was_made_is_hidden_at_the_next_refresh() {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(3, |at, _| match at {
            0 => reply("201 Created", ""),
            _ => reply("204 No Content", ""),
        });
        let (target, mut snapshot) =
            item(Kind::Task, "Pair with Quill Latecomer, ask Hollis Quent");
        snapshot.host = Some("Hollis Quent".into());
        let store = Shares::new(dir.path().into());
        let link = store
            .create(
                PROJECT,
                &target,
                &snapshot,
                Visibility::Anyone,
                true,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let sealed = body(&incoming(&requests));
        assert!(strings(&decrypt(&link, sealed["sealed"].as_str().unwrap())).contains("Quill"));
        // The refresh loop passes the room's members as they are now: no one new, nothing sent.
        assert!(!store
            .refresh(PROJECT, &target, &snapshot, &[], &room, &api, &|| true)
            .unwrap());
        // Someone new is hidden at the next pass, without the host touching the link.
        let people = ["Quill Latecomer".to_string()];
        assert!(store
            .refresh(PROJECT, &target, &snapshot, &people, &room, &api, &|| true)
            .unwrap());
        let page = strings(&decrypt(
            &link,
            body(&incoming(&requests))["sealed"].as_str().unwrap(),
        ));
        assert!(
            !page.contains("Quill") && !page.contains("Latecomer"),
            "{page}"
        );
        assert!(
            page.contains("Hollis Quent"),
            "the host's own name stays: {page}"
        );
        // A name known as one of the people that is now the host's is no longer hidden.
        store
            .learn_people(PROJECT, &target, &room, Some("Quill Latecomer".into()), &[])
            .unwrap();
        assert!(store
            .refresh(PROJECT, &target, &snapshot, &[], &room, &api, &|| true)
            .unwrap());
        let page = strings(&decrypt(
            &link,
            body(&incoming(&requests))["sealed"].as_str().unwrap(),
        ));
        assert!(page.contains("Quill Latecomer"), "{page}");
    }

    #[test]
    fn a_refresh_that_learns_no_one_new_writes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let (room, api, requests) = serve(1, |_, _| reply("201 Created", ""));
        let (target, mut snapshot) = item(Kind::Task, "Ask Hollis Quent");
        snapshot.host = Some("Hollis Quent".into());
        snapshot.names = vec!["Dana Example".into()];
        let store = Shares::new(dir.path().into());
        store
            .create(
                PROJECT,
                &target,
                &snapshot,
                Visibility::Anyone,
                true,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let _ = incoming(&requests);
        let file = dir.path().join(FILE);
        let written = || fs::metadata(&file).unwrap().modified().unwrap();
        let before = written();
        std::thread::sleep(Duration::from_millis(20));
        // The room's members may list the host, and the people already known.
        let people = ["Hollis Quent".to_string(), "Dana Example".to_string()];
        for _ in 0..2 {
            assert!(!store
                .refresh(PROJECT, &target, &snapshot, &people, &room, &api, &|| true)
                .unwrap());
        }
        assert_eq!(
            written(),
            before,
            "the table was saved with nothing new in it"
        );
    }
}
