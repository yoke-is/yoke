//! The host's saved item links. Only the sealed snapshot is sent to the relay.

use crate::item_share_mentions::mentioned;
pub use crate::item_share_mentions::Mention;
use crate::item_share_preview::Preview;
use crate::relay::{Api, ItemShareCreated, Token, ITEM_SHARE_STOPPED};
use crate::room::{Room, MAX_PLAIN};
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
const BAD_ROOM: &str = "This project's sharing room isn't available.";
const NO_LINK: &str = "This item has no working share link. Create a new one to share it.";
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

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Visibility {
    Anyone,
    Members,
}

#[derive(Serialize)]
pub struct Snapshot {
    pub kind: Kind,
    pub id: String,
    pub title: String,
    pub text: String,
    /// The names the project answers to, from the window. Only those `text` mentions are sealed
    /// into the link; the link keeps the table, so a refresh draws a later mention of a name on it.
    #[serde(skip)]
    pub who: Vec<Mention>,
    #[serde(flatten)]
    pub more: More,
}

/// What the link's page reads, sealed.
#[derive(Serialize)]
struct Plain<'a> {
    kind: Kind,
    id: &'a str,
    title: &'a str,
    text: &'a str,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    mentions: Vec<Mention>,
    #[serde(flatten)]
    more: &'a More,
}

/// What the shared page needs to draw an item as its panel in the app. A snapshot with a
/// `status` carries the description alone in `text`; one without has the status in its words.
#[derive(Default, Serialize)]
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pending: Option<LinkPending>,
    /// Whether the link's card shows its sender and opening words: as last asked, when unconfirmed.
    pub preview: bool,
    /// The relay never confirmed the last change to the preview, so it may or may not hold one.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub preview_unconfirmed: bool,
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
    Pending { sealed: String },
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
    digest: String,
    #[serde(default)]
    refresh_pending: bool,
    publication: Publication,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    who: Vec<Mention>,
    /// The relay holds a card preview for the link, in plain text. Off until the host turns it on.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    preview: bool,
    /// A preview change sent but not confirmed: on or off as asked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_preview: Option<bool>,
}

impl Saved {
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
            pending: None,
            preview: self.pending_preview.unwrap_or(self.preview),
            preview_unconfirmed: self.pending_preview.is_some(),
        })
    }

    fn unconfirmed(&self, pending: LinkPending) -> LinkView {
        LinkView {
            url: String::new(),
            visibility: self.visibility,
            pending: Some(pending),
            preview: self.pending_preview.unwrap_or(self.preview),
            preview_unconfirmed: self.pending_preview.is_some(),
        }
    }
}

/// The item that the shared link `share` in `dir` publishes, as this Mac saved it.
pub fn shared_item(dir: &std::path::Path, share: &str) -> Option<Target> {
    let saved: Vec<Saved> = serde_json::from_slice(&fs::read(dir.join(FILE)).ok()?).ok()?;
    saved.into_iter().find(|s| s.id == share).map(|s| s.target)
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
        let at = if let Some(at) = at {
            if let Some(link) = shares[at].view() {
                return Ok(link);
            }
            let share = &shares[at];
            let superseded = matches!(share.publication, Publication::Pending { .. })
                && (share.visibility != visibility
                    || share.digest
                        != fingerprint(&snapshot_bytes(target, snapshot, &snapshot.who)?));
            if superseded {
                // The earlier POST may have landed with what the host no longer asks for. Its
                // record stays until the relay confirms the id is gone.
                api.revoke_item_share(&share.id)?;
                self.prepare(&mut shares, project, target, snapshot, visibility, room)?
            } else if matches!(shares[at].publication, Publication::Revoking) {
                // Finish an earlier explicit revoke before a new link can be made.
                self.finish_revoke(&mut shares, at, api)?;
                self.prepare(&mut shares, project, target, snapshot, visibility, room)?
            } else {
                at
            }
        } else {
            self.prepare(&mut shares, project, target, snapshot, visibility, room)?
        };
        let share = &shares[at];
        let Publication::Pending { sealed } = &share.publication else {
            return Err(NO_LINK.into());
        };
        if let ItemShareCreated::IdUsed =
            api.create_item_share(&share.id, share.visibility, sealed, may_send)?
        {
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

    fn prepare(
        &self,
        shares: &mut Vec<Saved>,
        project: &str,
        target: &Target,
        snapshot: &Snapshot,
        visibility: Visibility,
        room: &Room,
    ) -> Result<usize, String> {
        let plain = snapshot_bytes(target, snapshot, &snapshot.who)?;
        let key = random::<32>()?;
        let sealed = seal(&key, &plain)?;
        let id = random::<16>()?
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        shares.retain(|share| share.project != project || &share.target != target);
        let at = shares.len();
        shares.push(Saved {
            project: project.into(),
            target: target.clone(),
            room: room.room.clone(),
            relay: room.relay.trim_end_matches('/').into(),
            id,
            key: B64.encode(key),
            visibility,
            pending_visibility: None,
            digest: fingerprint(&plain),
            refresh_pending: false,
            publication: Publication::Pending { sealed },
            who: snapshot.who.clone(),
            preview: false,
            pending_preview: None,
        });
        // Keep the only copy of the link key and the exact POST before contacting the relay.
        self.save(shares)?;
        Ok(at)
    }

    pub fn set_visibility(
        &self,
        project: &str,
        target: &Target,
        visibility: Visibility,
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
        let pending = shares[at].pending_visibility;
        if pending.is_some() || before != visibility {
            shares[at].pending_visibility = Some(visibility);
            self.save(&shares)?;
            api.set_item_share_visibility(&shares[at].id, visibility, may_send)?;
            shares[at].visibility = visibility;
            shares[at].pending_visibility = None;
            self.save(&shares)?;
            if before != visibility || pending.is_some_and(|requested| requested != visibility) {
                let undo = match before {
                    Visibility::Anyone => "allow anyone with the link again",
                    Visibility::Members => "limit the link to project members again",
                };
                self.log(&shares[at], "item_visibility", undo);
            }
        }
        shares[at].view().ok_or_else(|| NO_LINK.into())
    }

    /// Turns the card preview of the live link to a message on, sending `preview` to the relay in
    /// plain text, or with None off, deleting it there. A new link never has one.
    #[allow(clippy::too_many_arguments)]
    pub fn set_preview(
        &self,
        project: &str,
        target: &Target,
        preview: Option<&Preview>,
        room: &Room,
        api: &Api,
        may_send: &dyn Fn() -> bool,
    ) -> Result<LinkView, String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        check_room(project, room, api)?;
        if target.kind != Kind::Message {
            return Err("Only a message's link can show a preview.".into());
        }
        if !may_send() {
            return Err(ITEM_SHARE_STOPPED.into());
        }
        let mut shares = self.load()?;
        let at = live_at(&shares, project, target, room).ok_or(NO_LINK)?;
        let on = preview.is_some();
        let before = shares[at].preview;
        let pending = shares[at].pending_preview;
        // Saved first: a lost reply must leave the window saying the preview may be on.
        shares[at].pending_preview = Some(on);
        self.save(&shares)?;
        api.set_item_share_preview(&shares[at].id, preview, may_send)?;
        shares[at].preview = on;
        shares[at].pending_preview = None;
        self.save(&shares)?;
        if before != on || pending.is_some_and(|asked| asked != on) {
            let (action, undo) = if on {
                ("item_preview_on", "turn the link's preview off")
            } else {
                ("item_preview_off", "turn the link's preview on again")
            };
            self.log(&shares[at], action, undo);
        }
        shares[at].view().ok_or_else(|| NO_LINK.into())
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

    fn finish_revoke(&self, shares: &mut Vec<Saved>, at: usize, api: &Api) -> Result<(), String> {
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
        self.forget(shares, &|id| !projects.iter().any(|p| p == id), base, token)
    }

    /// Revoke on the relay every link of the removed project `project`, in whichever room each
    /// was made: the project's own, or the one kept for its links alone.
    pub fn forget_project(&self, project: &str, base: &str, token: &Token) -> Result<(), String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        self.forget(self.load()?, &|id| id == project, base, token)
    }

    /// Revoke the links of every project that `gone` names. Each record is kept until its relay
    /// confirms, so a later launch finishes what this one couldn't.
    fn forget(
        &self,
        mut shares: Vec<Saved>,
        gone: &dyn Fn(&str) -> bool,
        base: &str,
        token: &Token,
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
                Api::at(&share.relay, &share.room, token.clone()).forget_item_share(&share.id)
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
                    self.log(&revoked, "item_revoke", "none: the project was removed");
                }
                Err(error) => {
                    first.get_or_insert(error);
                    at += 1;
                }
            }
        }
        first.map_or(Ok(()), Err)
    }

    pub fn refresh(
        &self,
        project: &str,
        target: &Target,
        snapshot: &Snapshot,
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
        // The refresh loop reads the tracker, not the window: it keeps the table the link was made with.
        let who = if snapshot.who.is_empty() {
            &shares[at].who
        } else {
            &snapshot.who
        };
        let plain = snapshot_bytes(target, snapshot, who)?;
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
        api.replace_item_share(&shares[at].id, &sealed, may_send)?;
        shares[at].digest = digest;
        shares[at].refresh_pending = false;
        self.save(&shares)?;
        Ok(true)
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

fn snapshot_bytes(
    target: &Target,
    snapshot: &Snapshot,
    who: &[Mention],
) -> Result<Vec<u8>, String> {
    if target.id.is_empty() || target.kind != snapshot.kind || target.id != snapshot.id {
        return Err("That snapshot doesn't match the selected item.".into());
    }
    let plain = Plain {
        kind: snapshot.kind,
        id: &snapshot.id,
        title: &snapshot.title,
        text: &snapshot.text,
        mentions: mentioned(&snapshot.text, who),
        more: &snapshot.more,
    };
    let bytes = serde_json::to_vec(&plain).map_err(|_| "Yoke couldn't prepare this item.")?;
    if bytes.len() > MAX_PLAIN {
        return Err("This item is too large to share as a link.".into());
    }
    Ok(bytes)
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
        digest: String::new(),
        refresh_pending: false,
        publication: Publication::Live,
        who: Vec::new(),
        preview: false,
        pending_preview: None,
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
            .refresh(PROJECT, &target, &changed, &room, &api, &|| true)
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
        let (room, api, requests) = serve(4, |at, _| {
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
            serde_json::json!({ "visibility": "members", "sealed": sealed })
        );
        assert_eq!(
            decrypt(&link, sealed),
            serde_json::to_value(&selected).unwrap()
        );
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
            .set_visibility(PROJECT, &target, Visibility::Anyone, &room, &api, active)
            .unwrap();
        assert_eq!(wider.url, link.url);
        let patch = incoming(&requests);
        assert!(patch.starts_with("PATCH "));
        assert_eq!(body(&patch), serde_json::json!({ "visibility": "anyone" }));
        assert!(!reopened
            .refresh(PROJECT, &target, &selected, &room, &api, active)
            .unwrap());
        let (_, changed) = item(Kind::Task, "new selected text");
        assert!(reopened
            .refresh(PROJECT, &target, &changed, &room, &api, active)
            .unwrap());
        let put = incoming(&requests);
        assert!(put.starts_with("PUT "));
        let sent = body(&put);
        let refreshed = sent["sealed"].as_str().unwrap();
        assert_eq!(sent, serde_json::json!({ "sealed": refreshed }));
        assert_ne!(
            B64.decode(sealed).unwrap()[..12],
            B64.decode(refreshed).unwrap()[..12]
        );
        assert_eq!(
            decrypt(&link, refreshed),
            serde_json::to_value(&changed).unwrap()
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
            serde_json::to_value(&selected).unwrap()
        );
        assert_eq!(log(dir.path()).lines().count(), 1);
        assert!(restarted.live_items().unwrap().is_empty());
        assert!(!restarted
            .refresh(PROJECT, &target, &changed, &room, &api, &|| true)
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
                store.create(PROJECT, &target, snapshot, visibility, &room, &api, &|| {
                    true
                })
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
            let mut expected = serde_json::to_value(snapshot).unwrap();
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
            .refresh(PROJECT, &target, &snapshot, &room, &api, &|| true)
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
                    room,
                    &api,
                    &|| true,
                )
                .unwrap();
            let _ = incoming(&requests);
        }
        let token: Token = Arc::new(|| Ok("host-token".into()));
        assert!(store
            .forget_project(PROJECT, "https://elsewhere.test", &token)
            .is_err());
        assert!(store.forget_project(PROJECT, &room.relay, &token).is_err());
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
                    room,
                    &api,
                    &|| true,
                )
                .unwrap();
            let _ = incoming(&requests);
        }
        // A refusal isn't a confirmation: that link is kept, and the other is still tried.
        assert!(store.forget_project(PROJECT, &own.relay, &token).is_err());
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
        store.forget_project(PROJECT, &own.relay, &token).unwrap();
        assert!(incoming(&requests).starts_with(&format!("DELETE /api/rooms/{ROOM}/shares/")));
        assert!(store.load().unwrap().is_empty());
        // Nothing is left to ask the relay for.
        store.forget_project(PROJECT, &own.relay, &token).unwrap();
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
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        // A proxy's page: the link may still be live, so it is kept.
        assert!(store.forget_project(PROJECT, &room.relay, &token).is_err());
        assert!(store.get(PROJECT, &target, &room).unwrap().is_some());
        // The relay's own answer: no such link, so there is nothing left to keep.
        store.forget_project(PROJECT, &room.relay, &token).unwrap();
        assert!(store.load().unwrap().is_empty());
    }

    fn message_preview(text: &str) -> Preview {
        let people = crate::redact::People {
            host: Some("Dragon".into()),
            ..Default::default()
        };
        crate::item_share_preview::build("Dragon", text, people).unwrap()
    }

    #[test]
    fn a_message_link_sends_no_preview_until_turned_on_and_then_only_a_name_and_excerpt() {
        let dir = tempfile::tempdir().unwrap();
        let store = Shares::new(dir.path().into());
        let (room, api, requests) = serve(4, |at, _| {
            if at == 0 {
                reply("201 Created", "")
            } else {
                reply("204 No Content", "")
            }
        });
        let words = format!(
            "Mail dana@example.com about the launch. {}",
            "Everything else in this message stays sealed. ".repeat(6)
        );
        let (target, mut message) = item(Kind::Message, &words);
        message.title = "Message from Dragon".into();
        let link = store
            .create(
                PROJECT,
                &target,
                &message,
                Visibility::Anyone,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        assert!(!link.preview, "a new link's card shows no preview");
        let create = incoming(&requests);
        assert!(!create.contains("/preview"));
        for hidden in ["Dragon", "dana@example.com", "launch"] {
            assert!(
                !create.contains(hidden),
                "{hidden} left the Mac in plain text"
            );
        }
        let sent = body(&create);
        let keys: Vec<&String> = sent.as_object().unwrap().keys().collect();
        assert_eq!(keys, ["sealed", "visibility"]);
        assert!(
            requests.recv_timeout(Duration::from_millis(300)).is_err(),
            "nothing else is sent while the preview is off"
        );

        let preview = message_preview(&words);
        let shown = store
            .set_preview(PROJECT, &target, Some(&preview), &room, &api, &|| true)
            .unwrap();
        assert!(shown.preview && !shown.preview_unconfirmed);
        assert_eq!(shown.url, link.url);
        let put = incoming(&requests);
        let id = link
            .url
            .split('/')
            .nth(5)
            .unwrap()
            .split('#')
            .next()
            .unwrap();
        assert!(put.starts_with(&format!("PUT /api/rooms/{ROOM}/shares/{id}/preview ")));
        let key = link.url.split_once("#k=").unwrap().1;
        assert!(!put.contains(key));
        let sent = body(&put);
        assert_eq!(
            sent,
            serde_json::json!({ "name": "Dragon", "text": preview.text })
        );
        let excerpt = sent["text"].as_str().unwrap();
        assert!(excerpt.chars().count() <= crate::item_share_preview::TEXT_MAX);
        assert!(excerpt.starts_with("Mail [hidden] about the launch."));
        assert!(!excerpt.contains("dana@example.com"));
        assert!(
            Shares::new(dir.path().into())
                .get(PROJECT, &target, &room)
                .unwrap()
                .unwrap()
                .preview
        );

        let off = store
            .set_preview(PROJECT, &target, None, &room, &api, &|| true)
            .unwrap();
        assert!(!off.preview);
        let delete = incoming(&requests);
        assert!(delete.starts_with(&format!("DELETE /api/rooms/{ROOM}/shares/{id}/preview ")));
        assert!(delete.split_once("\r\n\r\n").unwrap().1.is_empty());
        let entries = log(dir.path());
        assert!(entries.contains("item_preview_on") && entries.contains("item_preview_off"));

        store.revoke(PROJECT, &target, &room, &api).unwrap();
        assert!(incoming(&requests).starts_with(&format!("DELETE /api/rooms/{ROOM}/shares/{id} ")));
    }

    #[test]
    fn only_a_message_link_takes_a_preview_and_a_lost_reply_says_it_may_be_on() {
        let dir = tempfile::tempdir().unwrap();
        let store = Shares::new(dir.path().into());
        let (room, api, requests) = serve(3, |at, _| match at {
            0 | 1 => reply("201 Created", ""),
            _ => reply("503 Service Unavailable", "{}"),
        });
        let (task, snapshot) = item(Kind::Task, CONTENT);
        store
            .create(
                PROJECT,
                &task,
                &snapshot,
                Visibility::Anyone,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let _ = incoming(&requests);
        let preview = message_preview("words");
        assert!(store
            .set_preview(PROJECT, &task, Some(&preview), &room, &api, &|| true)
            .is_err());
        assert!(requests.recv_timeout(Duration::from_millis(300)).is_err());

        let (message, snapshot) = item(Kind::Message, CONTENT);
        let other = Target {
            id: "another-message".into(),
            ..message
        };
        let snapshot = Snapshot {
            id: other.id.clone(),
            ..snapshot
        };
        assert!(store
            .set_preview(PROJECT, &other, Some(&preview), &room, &api, &|| false)
            .is_err());
        store
            .create(
                PROJECT,
                &other,
                &snapshot,
                Visibility::Anyone,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let _ = incoming(&requests);
        // Stopped: nothing is sent.
        assert!(store
            .set_preview(PROJECT, &other, Some(&preview), &room, &api, &|| false)
            .is_err());
        assert!(store
            .set_preview(PROJECT, &other, Some(&preview), &room, &api, &|| true)
            .is_err());
        assert!(incoming(&requests).contains("/preview "));
        let unsure = Shares::new(dir.path().into())
            .get(PROJECT, &other, &room)
            .unwrap()
            .unwrap();
        assert!(unsure.preview && unsure.preview_unconfirmed);
        assert!(!unsure.url.is_empty(), "the link itself still works");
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
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let _ = incoming(&requests);
        assert!(store
            .set_visibility(PROJECT, &target, Visibility::Anyone, &room, &api, &|| true)
            .is_err());
        let first_patch = incoming(&requests);
        let restarted = Shares::new(dir.path().into());
        let pending = restarted.get(PROJECT, &target, &room).unwrap().unwrap();
        assert!(pending.url.is_empty());
        assert!(pending.pending == Some(LinkPending::Visibility));
        assert!(restarted.live_items().unwrap().is_empty());
        let (_, changed) = item(Kind::Task, "New snapshot");
        assert!(!restarted
            .refresh(PROJECT, &target, &changed, &room, &api, &|| true)
            .unwrap());
        let restored = restarted
            .set_visibility(PROJECT, &target, Visibility::Members, &room, &api, &|| true)
            .unwrap();
        assert_eq!(
            incoming(&requests).lines().next(),
            first_patch.lines().next()
        );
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
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let _ = incoming(&requests);
        assert!(store
            .refresh(PROJECT, &target, &changed, &room, &api, &|| true)
            .is_err());
        assert!(incoming(&requests).starts_with("PUT "));
        let restarted = Shares::new(dir.path().into());
        assert!(restarted
            .refresh(PROJECT, &target, &snapshot, &room, &api, &|| true)
            .unwrap());
        let put = incoming(&requests);
        assert!(put.starts_with("PUT "));
        assert_eq!(
            decrypt(&link, body(&put)["sealed"].as_str().unwrap()),
            serde_json::to_value(snapshot).unwrap()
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
}
