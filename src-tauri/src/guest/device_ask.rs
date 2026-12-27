//! This Mac's own place in a joined project whose key changes (K4, K5 and K6a of
//! docs/superpowers/specs/2026-12-16-device-sealed-room-key-design.md): asking the host for it,
//! and then reading each newer epoch's key from the relay.
//!
//! Until the member confirms that the host sees the code on this screen, nothing the host's
//! answers carry is read ([`Asking`]). From then on the host key they pinned decides: a newer
//! epoch counts only once that key announced it, whatever a frame's label says.

use super::GuestRoom;
use crate::device::ask::{Asking, FromHost, Seat, KIND};
use crate::device::epochs::{Announcement, KeyRow, Unread, WAITING};
use crate::device::DeviceKey;
use crate::room::Frame;
use crate::seal::RoomKey;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// How often the relay is asked for this device's keys on one connection: a relay can label any
/// number of frames as newer.
const KEYS_EVERY: Duration = Duration::from_secs(30);

/// This Mac's device key, made on first need.
pub(super) fn load_device_key() -> Result<DeviceKey, String> {
    // A test never reads or writes a person's Keychain.
    if cfg!(test) {
        return Err("no Keychain in tests".into());
    }
    let service = if cfg!(debug_assertions) {
        crate::device::DEV_SERVICE
    } else {
        crate::device::SERVICE
    };
    DeviceKey::load_or_make(&crate::device::Keychain {
        service: service.into(),
    })
}

/// The device ask and key reads of a joined room, in memory; the [`Seat`] is saved with it.
pub(super) struct DeviceAsk {
    /// Whether this app offers to ask.
    pub(super) on: bool,
    asking: Option<Asking>,
    key: Option<Arc<DeviceKey>>,
    pub(super) out: Vec<Frame>,
    want_keys: bool,
    read_at: Option<Instant>,
    /// Another host key than the pinned one announced a newer epoch. Only a relay's word, so it
    /// stops nothing: it offers to ask the host again.
    other_host: bool,
}

impl Default for DeviceAsk {
    fn default() -> DeviceAsk {
        DeviceAsk {
            on: crate::device::ask::ON,
            asking: None,
            key: None,
            out: Vec::new(),
            want_keys: false,
            read_at: None,
            other_host: false,
        }
    }
}

/// Where asking the host for this device stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DeviceStep {
    /// The host needs to confirm this Mac, and it hasn't asked yet.
    Needed,
    /// Asked: waiting for the host's Mac to answer.
    Asked,
    /// The code is up, for the member to read to the host.
    Code,
    /// The member said the host sees it: waiting for the host's Admit.
    Confirmed,
    /// The exchange broke off.
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DeviceView {
    pub step: DeviceStep,
    pub code: Option<String>,
}

/// What the relay keeps for a device: every announcement, and the rows naming the device.
#[derive(Debug, Default)]
pub(super) struct KeptKeys {
    pub(super) epochs: Vec<Announcement>,
    pub(super) rows: Vec<serde_json::Value>,
}

/// Reads them with the member's sign-in.
pub(super) fn read_keys(
    relay: &str,
    room: &str,
    device: &str,
    token: &str,
) -> Result<KeptKeys, String> {
    #[derive(Deserialize)]
    struct Epochs {
        epochs: Vec<Epoch>,
    }
    #[derive(Deserialize)]
    struct Epoch {
        announcement: String,
    }
    #[derive(Deserialize)]
    struct Rows {
        rows: Vec<serde_json::Value>,
    }
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(15))
        .build();
    let get = |path: &str| {
        agent
            .get(&format!("{relay}/api/rooms/{room}/{path}"))
            .set("Authorization", &format!("Bearer {token}"))
            .call()
            .map_err(|e| e.to_string())
    };
    let epochs: Epochs = get("epochs")?.into_json().map_err(|e| e.to_string())?;
    let rows: Rows = get(&format!("keys?device={device}"))?
        .into_json()
        .map_err(|e| e.to_string())?;
    Ok(KeptKeys {
        epochs: (epochs.epochs.iter())
            .filter_map(|e| Announcement::from_wire(&e.announcement))
            .collect(),
        rows: rows.rows,
    })
}

impl GuestRoom {
    /// This Mac's device key, loaded once.
    pub(super) fn device_key(&mut self) -> Result<Arc<DeviceKey>, String> {
        if let Some(k) = &self.device.key {
            return Ok(Arc::clone(k));
        }
        let key = Arc::new((self.load_device_key)()?);
        self.device.key = Some(Arc::clone(&key));
        Ok(key)
    }

    /// Nothing may be sent: the room's key is newer than the one this Mac holds. With a pinned
    /// host key only its signed announcement says so; without one, a frame's label does.
    pub(super) fn behind(&self) -> bool {
        match &self.j.device {
            Some(seat) => seat.keys.waiting(),
            None => self.newer.is_some(),
        }
    }

    fn needs_device(&self) -> bool {
        self.device.on && self.j.admitted && (self.behind() || self.device.other_host)
    }

    pub(super) fn device_view(&self) -> Option<DeviceView> {
        if self.j.removed {
            return None;
        }
        let Some(a) = &self.device.asking else {
            return self.needs_device().then_some(DeviceView {
                step: DeviceStep::Needed,
                code: None,
            });
        };
        let code = a.code().map(str::to_string);
        let step = match (&code, a.over(), a.confirmed()) {
            (_, true, _) => DeviceStep::Failed,
            (None, ..) => DeviceStep::Asked,
            (Some(_), _, false) => DeviceStep::Code,
            (Some(_), _, true) => DeviceStep::Confirmed,
        };
        Some(DeviceView { step, code })
    }

    /// Ask the host to confirm this Mac, called `name` in their list; again, in place of an ask
    /// before. The socket sends it.
    pub fn ask_for_device(&mut self, name: &str) -> Result<(), String> {
        if self.j.removed {
            return Err(self.ended().into());
        }
        if !self.needs_device() {
            return Err("This Mac doesn't need the owner to confirm it.".into());
        }
        let key = self.device_key()?;
        let (asking, body) = Asking::start(&self.j.room, &self.j.member, &key, name);
        self.device.asking = Some(asking);
        self.device.out = vec![device_frame(body)];
        Ok(())
    }

    /// The member pressed "The owner sees this code": from here the host's hand-over is read.
    pub fn host_sees_code(&mut self) -> Result<(), String> {
        let Some(a) = &mut self.device.asking else {
            return Err("There's no code on this Mac to confirm.".into());
        };
        a.confirm();
        self.take_seat()
    }

    /// The host's answer to this Mac's ask, or to another of this person's.
    pub(super) fn on_device(&mut self, body: &str) {
        let Some(asking) = &mut self.device.asking else {
            return;
        };
        let Ok(said) = serde_json::from_str::<FromHost>(body) else {
            eprintln!("yoke: an unreadable device answer from the host");
            return;
        };
        match asking.take(said) {
            Ok(reveal) => self.device.out.extend(reveal.map(device_frame)),
            Err(e) => eprintln!("yoke: asking the host for this device broke off: {e:?}"),
        }
        if let Err(e) = self.take_seat() {
            eprintln!("yoke: taking this device's room key: {e}");
        }
    }

    /// Take the room key once a hand-over passes: then reconnect, so the relay replays what
    /// couldn't be read.
    fn take_seat(&mut self) -> Result<(), String> {
        let key = self.device_key()?;
        let Some(seat) = self.device.asking.as_mut().and_then(|a| a.seat(&key)) else {
            return Ok(());
        };
        self.device.asking = None;
        self.device.other_host = false;
        self.j.device = Some(Box::new(seat));
        self.j.key_ask = None;
        self.j.key_token = None;
        self.key_ask = None;
        self.newest_key();
        Ok(())
    }

    /// Seal with the newest key this device's seat holds, and read again what waited for it.
    fn newest_key(&mut self) {
        let Some(key) = self.j.device.as_ref().and_then(|s| s.keys.newest()) else {
            return;
        };
        self.j.key = key.encode();
        self.key = key;
        self.newer = None;
        if self.problem.as_deref() == Some(WAITING) {
            self.problem = None;
        }
        self.canvas_resync = true;
        self.rejoin = true;
        self.persist();
    }

    /// The key for a frame's body at `seq`: this device's for the body's epoch, or the one room
    /// key of a guest without a seat.
    pub(super) fn opening(&self, body: &str, seq: Option<u64>) -> RoomKey {
        let theirs = self.j.device.as_ref().and_then(|seat| {
            let epoch = crate::seal::epoch_of(body).ok()?;
            seat.keys.reading(epoch, seq).ok()
        });
        theirs.unwrap_or_else(|| self.key.clone())
    }

    /// Whether a frame's body is under an earlier key than the newest this device knows of. False
    /// for a guest without a seat, who knows of one key only.
    pub(super) fn under_earlier_key(&self, body: &str) -> bool {
        let epoch = crate::seal::epoch_of(body);
        (self.j.device.as_ref()).is_some_and(|s| !epoch.is_ok_and(|e| s.keys.may_act_on(e)))
    }

    /// Whether a frame can't be read with this device's keys. One under a newer epoch waits, and
    /// the relay's keys are read; one under an epoch this device never got is passed for good.
    pub(super) fn unread(&mut self, f: &Frame) -> bool {
        let body = f.body.as_deref().unwrap_or_default();
        let from_host = self.is_host(f.from.as_deref());
        let Some(seat) = &mut self.j.device else {
            let newer = crate::seal::epoch_of(body).is_ok_and(|e| e > self.key.epoch());
            // Any other frame is held where it is taken in.
            if f.kind != crate::dm::KIND || !newer {
                return false;
            }
            self.left_unread(f.seq);
            return true;
        };
        if f.kind == crate::room::EPOCH {
            if let Ok(a) = serde_json::from_str::<Announcement>(body) {
                self.device.want_keys |= seat.keys.announced(&a);
            }
            return true;
        }
        // A private channel's epochs are its own.
        if f.kind == crate::room::CHANNEL {
            return false;
        }
        let Ok(epoch) = crate::seal::epoch_of(body) else {
            return false;
        };
        match seat.keys.reading(epoch, f.seq) {
            Err(Unread::Newer(_)) => {
                self.device.want_keys = true;
                self.left_unread(f.seq);
            }
            Err(_) => {
                if let Some(seq) = f.seq.filter(|&s| s > self.j.last_seq) {
                    self.j.last_seq = seq;
                    self.persist();
                }
            }
            Ok(_) => {
                if let Some(seq) = f.seq.filter(|_| from_host) {
                    if seat.keys.begins(epoch, seq) {
                        self.persist();
                    }
                }
                return false;
            }
        }
        true
    }

    /// The frame at `seq` waits for a newer key.
    pub(super) fn left_unread(&mut self, seq: Option<u64>) {
        let Some(seq) = seq.filter(|&s| s > self.j.last_seq) else {
            return;
        };
        if self.j.unread_from.is_none_or(|first| seq < first) {
            self.j.unread_from = Some(seq);
            self.persist();
        }
    }

    /// Where a new connection starts: before the first frame left unread, which is noted again
    /// if it still can't be read.
    pub(super) fn since(&mut self) -> u64 {
        if let Some(first) = self.j.unread_from.take() {
            self.j.last_seq = self.j.last_seq.min(first.saturating_sub(1));
        }
        let from = self.j.last_seq;
        self.j.dms_taken.retain(|&s| s > from);
        self.j.last_seq
    }

    /// Read this device's keys from the relay on each new connection.
    pub(super) fn device_connected(&mut self) {
        self.device.want_keys = self.j.device.is_some();
        self.device.read_at = None;
    }

    /// Where to read this device's keys now, when they're wanted: the relay, room and device id.
    pub(super) fn keys_due(&mut self, now: Instant) -> Option<(String, String, String)> {
        let lately = |at: Instant| now.duration_since(at) < KEYS_EVERY;
        if !self.device.want_keys || self.device.read_at.is_some_and(lately) {
            return None;
        }
        self.device.read_at = Some(now);
        let key = match self.device_key() {
            Ok(k) => k,
            Err(e) => {
                eprintln!("yoke: this device's key: {e}");
                return None;
            }
        };
        Some((self.j.relay.clone(), self.j.room.clone(), key.id()))
    }

    /// What the relay keeps for this device: only announcements the pinned host key signed count,
    /// and only rows they cover open.
    pub(super) fn take_keys(&mut self, kept: KeptKeys) {
        self.device.want_keys = false;
        let Ok(me) = self.device_key() else {
            return;
        };
        let Some(seat) = &mut self.j.device else {
            return;
        };
        let was = seat.keys.current();
        let mut other = false;
        for a in &kept.epochs {
            if !seat.keys.announced(a) {
                let newer = was.is_none_or(|w| a.body.epoch > w);
                other |= a.body.host != seat.keys.host && newer;
            }
        }
        for v in &kept.rows {
            let Some(row) = KeyRow::from_wire(v, &seat.keys.room, &seat.keys.host) else {
                continue;
            };
            if let Err(e) = seat.keys.take_row(&me, &seat.view, &row) {
                eprintln!("yoke: a room key on the relay was refused: {e:?}");
            }
        }
        let (now, waiting) = (seat.keys.current(), seat.keys.waiting());
        self.device.other_host = other;
        if now > was {
            self.newest_key();
        } else {
            self.persist();
        }
        if waiting {
            self.problem = Some(WAITING.into());
        }
    }
}

fn device_frame(body: String) -> Frame {
    Frame {
        v: 1,
        kind: KIND.into(),
        body: Some(body),
        ..Frame::default()
    }
}

/// The key a room opens with: its device's newest, when it has a place there.
pub(super) fn seat_key(seat: Option<&Seat>, room: &str) -> Option<RoomKey> {
    seat.filter(|s| s.view.room == room)
        .and_then(|s| s.keys.newest())
}

#[cfg(test)]
mod tests;
