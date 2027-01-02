//! A key per install, and the chain of signed statements that says which of a member's devices
//! a room trusts (docs/superpowers/specs/2026-12-16-device-sealed-room-key-design.md, K1, K2,
//! K2a and §11).
//!
//! Each install has one device key: an Ed25519 key that signs and an X25519 key that keys are
//! wrapped to, kept together in one Keychain item (`is.yoke.app.device`). Its id is the first 16
//! bytes of SHA-256 over both public keys. Sign-out leaves it: it belongs to the install.
//!
//! In each room the host's app keeps every member's chain: the first device, which only the
//! host's Admit or a confirmed K4 code puts there, and each later device, which a device already
//! in the chain signs in. The host numbers what it stores and countersigns it with its own device
//! key; member devices pin that key when they are first handed the room key and trust a device
//! only through the host's countersignatures, so a relay, which holds no device's signing key,
//! can neither add a device nor make an addition count that the host refused or held.
//!
//! Revoking a device takes effect at once on the member's own other devices
//! ([`MemberView::note_revocation`]). The host countersigns a revocation without asking only when
//! the host made it or it is a plain self-revocation; any other waits for the host's dialog
//! ([`HostChains::countersign_revocation`]). While it waits, whatever the revoked device signs is
//! held, and counts only if the host declines the revocation.

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine;
use ring::signature::{Ed25519KeyPair, KeyPair, UnparsedPublicKey, ED25519};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use x25519_dalek::{PublicKey, StaticSecret};

/// The Keychain service of the device key, beside the Clerk item.
pub const SERVICE: &str = "is.yoke.app.device";
/// The same in development builds, so a dev build never takes the installed app's key.
pub const DEV_SERVICE: &str = "is.yoke.app.dev.device";
const ACCOUNT: &str = "device";

const STATEMENT: &[u8] = b"yoke-device-statement-v1\0";
const COUNTERSIGN: &[u8] = b"yoke-device-countersign-v1\0";

fn random<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    getrandom::getrandom(&mut b).expect("the system's random source");
    b
}

fn decode32(s: &str) -> Option<[u8; 32]> {
    B64.decode(s).ok()?.try_into().ok()
}

fn hash(parts: &[&[u8]]) -> [u8; 32] {
    let mut h = Sha256::new();
    for p in parts {
        h.update(p);
    }
    h.finalize().into()
}

/// Where the device key is kept between launches.
pub trait Vault {
    fn get(&self) -> Result<Option<Vec<u8>>, String>;
    fn set(&self, bytes: &[u8]) -> Result<(), String>;
}

/// The login Keychain item, written from Yoke's own process like the Clerk item.
pub struct Keychain {
    pub service: String,
}

impl Vault for Keychain {
    fn get(&self) -> Result<Option<Vec<u8>>, String> {
        crate::keychain::get(&self.service, ACCOUNT)
            .map_err(|code| format!("Keychain read failed ({code})"))
    }
    fn set(&self, bytes: &[u8]) -> Result<(), String> {
        crate::keychain::set(&self.service, ACCOUNT, bytes)
            .map_err(|code| format!("Keychain write failed ({code})"))
    }
}

#[derive(Serialize, Deserialize)]
struct Stored {
    sign: String,
    kx: String,
}

/// This install's device key.
// No Debug or Clone: it holds secrets.
pub struct DeviceKey {
    seed: [u8; 32],
    pair: Ed25519KeyPair,
    kx: StaticSecret,
}

impl DeviceKey {
    fn from_parts(seed: [u8; 32], kx: [u8; 32]) -> Option<DeviceKey> {
        Some(DeviceKey {
            pair: Ed25519KeyPair::from_seed_unchecked(&seed).ok()?,
            seed,
            kx: StaticSecret::from(kx),
        })
    }

    #[cfg(test)]
    pub(crate) fn copy(&self) -> DeviceKey {
        DeviceKey::from_parts(self.seed, self.kx.to_bytes()).expect("a key's own parts")
    }

    pub fn random() -> DeviceKey {
        DeviceKey::from_parts(random(), random()).expect("any 32 bytes are an Ed25519 seed")
    }

    /// The key kept in `vault`, made and saved there on first need. An item that can't be read
    /// is an error, never a reason to make a new key over it.
    pub fn load_or_make(vault: &dyn Vault) -> Result<DeviceKey, String> {
        if let Some(bytes) = vault.get()? {
            let s: Stored = serde_json::from_slice(&bytes)
                .map_err(|_| "the device key in the Keychain is unreadable".to_string())?;
            return decode32(&s.sign)
                .zip(decode32(&s.kx))
                .and_then(|(sign, kx)| DeviceKey::from_parts(sign, kx))
                .ok_or_else(|| "the device key in the Keychain is unreadable".into());
        }
        let key = DeviceKey::random();
        let stored = Stored {
            sign: B64.encode(key.seed),
            kx: B64.encode(key.kx.to_bytes()),
        };
        vault.set(&serde_json::to_vec(&stored).map_err(|e| e.to_string())?)?;
        Ok(key)
    }

    pub fn public(&self) -> DevicePublic {
        DevicePublic {
            sign: B64.encode(self.pair.public_key().as_ref()),
            kx: B64.encode(PublicKey::from(&self.kx).as_bytes()),
        }
    }

    pub fn id(&self) -> String {
        self.public().id()
    }

    fn sign(&self, domain: &[u8], msg: &[u8]) -> String {
        B64.encode(self.pair.sign(&[domain, msg].concat()).as_ref())
    }

    /// The X25519 secret keys are wrapped to.
    pub(crate) fn kx_secret(&self) -> &StaticSecret {
        &self.kx
    }
}

/// A device's public keys, base64url.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DevicePublic {
    pub sign: String,
    pub kx: String,
}

impl DevicePublic {
    /// The first 16 bytes of SHA-256 over both public keys, base64url; empty for keys that
    /// don't decode, which no device has.
    pub fn id(&self) -> String {
        match (decode32(&self.sign), decode32(&self.kx)) {
            (Some(s), Some(k)) => B64.encode(&hash(&[&s, &k])[..16]),
            _ => String::new(),
        }
    }

    /// Both keys decode to 32 bytes, as every device's do.
    pub fn is_valid(&self) -> bool {
        decode32(&self.sign).is_some() && decode32(&self.kx).is_some()
    }

    fn verify(&self, domain: &[u8], msg: &[u8], sig: &str) -> bool {
        let (Some(key), Ok(sig)) = (decode32(&self.sign), B64.decode(sig)) else {
            return false;
        };
        UnparsedPublicKey::new(&ED25519, key)
            .verify(&[domain, msg].concat(), &sig)
            .is_ok()
    }
}

/// What a statement says.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Claim {
    /// The signer adds `device` to its member's chain.
    Add {
        device: DevicePublic,
        name: String,
        added_at: u64,
    },
    /// The signer revokes `target`. `keep` re-signs devices of the target's subtree (empty when
    /// the signer revokes itself); `listed` is the subtree as the signer saw it, which the host
    /// shows but never goes by.
    Revoke {
        target: String,
        keep: Vec<String>,
        listed: Vec<String>,
        at: u64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Body {
    pub room: String,
    pub member: String,
    /// The member's chain id in the room (K2).
    pub chain: String,
    /// The signer's admission it was signed under ([`Record::admission`]); empty for the host's
    /// own.
    pub admission: String,
    pub claim: Claim,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Signer {
    Device(String),
    Host,
}

/// A chain statement, signed by a device (or by the host for its own revocations).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Statement {
    pub body: Body,
    pub signer: Signer,
    sig: String,
}

fn body_bytes(b: &Body) -> Vec<u8> {
    serde_json::to_vec(b).expect("a statement serializes")
}

impl Statement {
    pub fn sign(key: &DeviceKey, body: Body) -> Statement {
        Statement {
            sig: key.sign(STATEMENT, &body_bytes(&body)),
            signer: Signer::Device(key.id()),
            body,
        }
    }

    fn by_host(host: &DeviceKey, body: Body) -> Statement {
        Statement {
            sig: host.sign(STATEMENT, &body_bytes(&body)),
            signer: Signer::Host,
            body,
        }
    }

    fn verify(&self, key: &DevicePublic) -> bool {
        key.verify(STATEMENT, &body_bytes(&self.body), &self.sig)
    }

    /// Names this statement in a countersignature and a pending decision.
    pub fn hash(&self) -> String {
        B64.encode(hash(&[
            &serde_json::to_vec(self).expect("a statement serializes")
        ]))
    }

    fn signer_id(&self) -> Option<&str> {
        match &self.signer {
            Signer::Device(id) => Some(id),
            Signer::Host => None,
        }
    }
}

/// What the host countersigned.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Counted {
    /// A device joins the chain; `added_by` is None for one the host's Admit or a K4 code put
    /// there. `admission` is what the device names in all it signs from here on. `waiting` are the
    /// revocations, by hash, it signed under an earlier one that still wait for the host.
    Add {
        device: DevicePublic,
        added_by: Option<String>,
        admission: String,
        waiting: Vec<String>,
    },
    /// These devices are revoked from this countersignature on.
    Revoke {
        revoked: Vec<String>,
        kept: Vec<String>,
    },
    /// The host declined a revocation of `target`: the member's devices that refused it on that
    /// revocation's word take its statements again.
    Decline { target: String, revocation: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CounterBody {
    pub room: String,
    pub member: String,
    pub chain: String,
    /// Starts again with each host key (K2a); devices order by (generation, number).
    pub generation: u64,
    pub number: u64,
    /// The statement countersigned; None for a first device.
    pub statement: Option<String>,
    pub counted: Counted,
    /// The host's Ed25519 key that signed it.
    pub host: String,
}

impl CounterBody {
    /// The device it adds to a chain, by member and device id.
    pub(crate) fn added(&self) -> Option<(String, String)> {
        match &self.counted {
            Counted::Add { device, .. } => Some((self.member.clone(), device.id())),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Countersign {
    pub body: CounterBody,
    sig: String,
}

fn sign_countersign(host: &DeviceKey, body: CounterBody) -> Countersign {
    Countersign {
        sig: host.sign(COUNTERSIGN, &Countersign::bytes(&body)),
        body,
    }
}

impl Countersign {
    fn unsigned(body: CounterBody) -> Countersign {
        Countersign {
            body,
            sig: String::new(),
        }
    }

    pub(crate) fn is_signed(&self) -> bool {
        !self.sig.is_empty()
    }

    /// An addition as the relay's `/chain` takes it from the host: the added device's row, with
    /// this countersignature's body, base64url of its JSON, as its statement. None for anything
    /// else, which `/chain` has no row for.
    pub fn wire(&self) -> Option<serde_json::Value> {
        let (member, device) = self.body.added()?;
        Some(serde_json::json!({
            "member": member,
            "device": device,
            "statement": B64.encode(Countersign::bytes(&self.body)),
            "signature": self.sig,
            "signer": self.body.host,
            "revoked": null,
        }))
    }

    fn bytes(b: &CounterBody) -> Vec<u8> {
        serde_json::to_vec(b).expect("a countersignature serializes")
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    WrongRoom,
    /// No chain for this member in the room: none admitted, or the room file is gone.
    NoChain,
    /// The statement names another chain id: from before a Remove or a host reinstall.
    WrongChain,
    /// The statement doesn't name its signer's current admission: signed before the host let that
    /// device back in.
    WrongAdmission,
    /// The signer isn't a trusted device in this member's chain, as a self-made first device
    /// isn't.
    UnknownSigner,
    BadSignature,
    /// The signer was revoked before the host stored the statement.
    SignerRevoked,
    AlreadyInChain,
    UnknownTarget,
    /// A device that revokes itself can't re-sign others; the host does that (K9).
    SelfRevocationResigns,
    /// The host can't change the kept set of a revocation another device signed.
    KeptSetIsTheStatements,
    NotPending,
    /// A key that doesn't decode, which no device has.
    BadKey,
    /// The host countersigned it before, and a later change to a device it names took its place.
    Settled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Record {
    pub public: DevicePublic,
    pub name: String,
    pub added_by: Option<String>,
    pub added_at: u64,
    /// The host's number for when it stored the addition. This and `revoked` order things within
    /// the generation they were stored in; `rekey` doesn't renumber them.
    pub stored: u64,
    pub countersigned: bool,
    /// Arrived after its signer's revocation, which is waiting for the host: "Added after
    /// removal".
    pub held: bool,
    /// The number of the countersigned revocation that ended it.
    pub revoked: Option<u64>,
    /// 16 random bytes that stand for this stay in the chain, made again when the host lets a
    /// revoked device back in. A statement names its signer's, so one from before a revocation
    /// never counts after it, and a revoked device can't guess the next to sign one ahead.
    pub admission: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Pending {
    statement: Statement,
    stored: u64,
    /// Statements from the target that arrived after this revocation.
    held: Vec<Statement>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Logged {
    statement: Option<String>,
    counted: Counted,
    /// Its countersignature's number, in the room's current generation.
    #[serde(default)]
    number: u64,
}

impl Logged {
    fn revokes(&self, id: &str) -> bool {
        matches!(&self.counted, Counted::Revoke { revoked, .. } if revoked.iter().any(|r| r == id))
    }
}

/// One member's chain in a room, as the host's room file keeps it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemberChain {
    pub chain: String,
    pub devices: BTreeMap<String, Record>,
    pending: Vec<Pending>,
    /// What was countersigned, in order, so a new host key can countersign it again, and so can
    /// this one when a statement is delivered again.
    log: Vec<Logged>,
}

impl MemberChain {
    /// The newest waiting revocations `signer` signed under another admission than `admission`.
    fn waiting_from_before(&self, signer: &str, admission: &str) -> Vec<String> {
        let earlier = self.pending.iter().rev().map(|p| &p.statement);
        earlier
            .filter(|s| s.signer_id() == Some(signer) && s.body.admission != admission)
            .take(WAITING_MAX)
            .map(Statement::hash)
            .collect()
    }

    /// The waiting revocation of device `id`, if there is one.
    fn pending_on(&self, id: &str) -> Option<usize> {
        self.pending.iter().position(
            |p| matches!(&p.statement.body.claim, Claim::Revoke { target, .. } if target == id),
        )
    }
}

/// A row of a pending revocation's dialog.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubtreeRow {
    pub id: String,
    pub name: String,
    pub added_at: u64,
    pub added_by: Option<String>,
    /// Held because its signer's revocation was waiting: it can't be kept.
    pub after_removal: bool,
}

/// A revocation the host has to confirm or decline, with what arrived from its target since.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decision {
    pub revocation: Statement,
    /// The target's live subtree from the host's own record.
    pub subtree: Vec<SubtreeRow>,
    pub held: Vec<Statement>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Accepted {
    Countersigned(Countersign),
    /// Its signer's revocation is waiting for the host.
    Held,
    /// A revocation that waits for the host's dialog.
    NeedsConfirmation(Decision),
}

/// What the host chose in the dialog. `keep` is for a device that revoked itself, whose kept
/// devices the host re-signs; for any other revocation it stays empty.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Confirmation {
    pub keep: Vec<String>,
}

/// The most earlier revocations an addition names, so it fits the relay's row for it
/// (`CHAIN_SIZES` in `relay/src/roomKeys.ts`).
const WAITING_MAX: usize = 32;

fn new_admission() -> String {
    B64.encode(random::<16>())
}

/// Every member's chain in one room the host's app hosts, kept in its room file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostChains {
    pub room: String,
    pub generation: u64,
    next: u64,
    pub members: BTreeMap<String, MemberChain>,
    /// Raised by one with each trust change, in the same write (K2a; see [`numbers`]).
    #[serde(default)]
    pub number: u64,
    /// Changes that add trust, written but not yet countersigned: they wait for the Keychain.
    #[serde(default)]
    waiting: Vec<numbers::Waiting>,
    #[serde(skip)]
    gate: numbers::Gate,
}

impl HostChains {
    pub fn new(room: &str) -> HostChains {
        HostChains {
            room: room.into(),
            generation: 0,
            next: 0,
            members: BTreeMap::new(),
            number: 0,
            waiting: Vec::new(),
            gate: numbers::Gate::ready(),
        }
    }

    fn number(&mut self) -> u64 {
        self.next += 1;
        self.next
    }

    fn countersign(
        &mut self,
        host: &DeviceKey,
        member: &str,
        statement: Option<String>,
        counted: Counted,
    ) -> Countersign {
        let number = self.number();
        let l = Logged {
            statement,
            counted,
            number,
        };
        let body = self.body_of(host, member, &l);
        let mc = self.members.get_mut(member).expect("a member with a chain");
        mc.log.push(l);
        if self.gate.staging {
            self.gate.staged.push(body.clone());
            return Countersign::unsigned(body);
        }
        sign_countersign(host, body)
    }

    fn body_of(&self, host: &DeviceKey, member: &str, l: &Logged) -> CounterBody {
        CounterBody {
            room: self.room.clone(),
            member: member.into(),
            chain: self.members[member].chain.clone(),
            generation: self.generation,
            number: l.number,
            statement: l.statement.clone(),
            counted: l.counted.clone(),
            host: host.public().sign,
        }
    }

    /// The device that added `id`, None for one the host admitted itself. While an admission waits
    /// for the Keychain nothing rests on it, so the addition from before it still answers, also of
    /// a device revoked in between.
    fn adder<'a>(&self, mc: &'a MemberChain, id: &str) -> Option<&'a str> {
        let counted = mc.log.iter().rev().filter(|l| !self.waits(l.number));
        let added = counted.filter_map(|l| match &l.counted {
            Counted::Add {
                device, added_by, ..
            } if device.id() == id => Some(added_by),
            _ => None,
        });
        let recorded = || mc.devices.get(id).map(|r| &r.added_by);
        added.into_iter().next().or_else(recorded)?.as_deref()
    }

    /// Every device reached by following recorded additions down from `from`, through revoked
    /// devices too, that isn't itself revoked (§11).
    fn live_subtree(&self, mc: &MemberChain, from: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut seen = BTreeSet::from([from.to_string()]);
        let mut next = vec![from.to_string()];
        while let Some(at) = next.pop() {
            for (id, r) in &mc.devices {
                if self.adder(mc, id) == Some(at.as_str()) && seen.insert(id.clone()) {
                    next.push(id.clone());
                    if r.revoked.is_none() {
                        out.push(id.clone());
                    }
                }
            }
        }
        out.sort();
        out
    }

    /// The countersignature `s` got before, for a device that sends it again because the first was
    /// lost on the way: unsigned while it waits for the Keychain, and refused once a device it added
    /// was revoked, even if that is back since, or every one it revoked was admitted again.
    fn counted_before(
        &mut self,
        host: &DeviceKey,
        s: &Statement,
    ) -> Option<Result<Countersign, Refusal>> {
        let mc = self.members.get(&s.body.member)?;
        let hash = s.hash();
        let at = (mc.log.iter()).rposition(|l| l.statement.as_deref() == Some(hash.as_str()))?;
        let (l, since) = (&mc.log[at], &mc.log[at + 1..]);
        let stands = match &l.counted {
            Counted::Add { device, .. } => !since.iter().any(|l| l.revokes(&device.id())),
            Counted::Revoke { .. } => {
                let again = self.revocation_again(host, &s.body.member, at);
                return Some(again.ok_or(Refusal::Settled));
            }
            Counted::Decline { .. } => true,
        };
        if !stands {
            return Some(Err(Refusal::Settled));
        }
        Some(Ok(self.counted_again(host, &s.body.member, at)))
    }

    /// The countersignature at `at` in `member`'s log, once more.
    fn counted_again(&mut self, host: &DeviceKey, member: &str, at: usize) -> Countersign {
        let l = &self.members[member].log[at];
        let body = self.body_of(host, member, l);
        // Staged by this same change, it waits for this change's own Keychain write.
        if self.waits(l.number) || self.gate.staged.contains(&body) {
            return Countersign::unsigned(body);
        }
        if self.gate.staging {
            if !self.gate.again.contains(&body) {
                self.gate.again.push(body.clone());
            }
            return Countersign::unsigned(body);
        }
        sign_countersign(host, body)
    }

    /// The revocation at `at` in `member`'s log, once more. When some of its devices were let back
    /// in since, a new countersignature names only the others: a member's device never takes back
    /// one it was told is revoked. None when all of them are back.
    fn revocation_again(
        &mut self,
        host: &DeviceKey,
        member: &str,
        at: usize,
    ) -> Option<Countersign> {
        let mc = &self.members[member];
        let l = &mc.log[at];
        let Counted::Revoke { revoked, kept } = &l.counted else {
            return None;
        };
        // One whose readmission still waits for the Keychain isn't back yet.
        if (revoked.iter()).all(|id| self.released_addition(mc, id).is_none()) {
            return Some(self.counted_again(host, member, at));
        }
        // But a new revocation would come after that readmission and undo it, so it isn't named.
        let is_revoked = |id: &&String| mc.devices.get(*id).is_some_and(|r| r.revoked.is_some());
        let still: Vec<String> = revoked.iter().filter(is_revoked).cloned().collect();
        if still.is_empty() {
            return None;
        }
        let (statement, kept) = (l.statement.clone(), kept.clone());
        let counted = Counted::Revoke {
            revoked: still,
            kept,
        };
        Some(self.countersign(host, member, statement, counted))
    }

    /// The member's chain id, made when their first device is admitted.
    pub fn chain_of(&self, member: &str) -> Option<&str> {
        self.members.get(member).map(|m| m.chain.as_str())
    }

    /// Trust `device` as one of `member`'s. Call it only on the host's Admit or a confirmed K4
    /// code: the only ways a device enters a chain without a trusted device signing it (K2).
    pub fn admit_device(
        &mut self,
        host: &DeviceKey,
        member: &str,
        device: DevicePublic,
        name: &str,
        now: u64,
    ) -> Result<Countersign, Refusal> {
        if !device.is_valid() {
            return Err(Refusal::BadKey);
        }
        let stored = self.number();
        let mc = self
            .members
            .entry(member.into())
            .or_insert_with(|| MemberChain {
                chain: B64.encode(random::<16>()),
                devices: BTreeMap::new(),
                pending: Vec::new(),
                log: Vec::new(),
            });
        // Admitted again while still trusted, it never left.
        let stays = mc.devices.get(&device.id()).filter(|r| r.revoked.is_none());
        let admission = stays.map_or_else(new_admission, |r| r.admission.clone());
        let waiting = mc.waiting_from_before(&device.id(), &admission);
        mc.devices.insert(
            device.id(),
            Record {
                public: device.clone(),
                name: name.into(),
                added_by: None,
                added_at: now,
                stored,
                countersigned: true,
                held: false,
                revoked: None,
                admission: admission.clone(),
            },
        );
        Ok(self.countersign(
            host,
            member,
            None,
            Counted::Add {
                device,
                added_by: None,
                admission,
                waiting,
            },
        ))
    }

    /// Remove ends the member's chain; if they come back, their first device starts a new
    /// one under a new chain id.
    pub fn remove_member(&mut self, member: &str) {
        self.members.remove(member);
        self.drop_unsigned(|b| b.member == member);
    }

    /// Check and store a statement a device sent, in the order the host receives it. One the host
    /// already countersigned stores nothing and gets that countersignature again.
    pub fn accept(&mut self, host: &DeviceKey, s: Statement) -> Result<Accepted, Refusal> {
        if s.body.room != self.room {
            return Err(Refusal::WrongRoom);
        }
        let member = s.body.member.clone();
        let mc = self.members.get(&member).ok_or(Refusal::NoChain)?;
        if s.body.chain != mc.chain {
            return Err(Refusal::WrongChain);
        }
        let signer = match &s.signer {
            Signer::Host => {
                return if s.verify(&host.public()) {
                    self.store_revocation(host, s)
                } else {
                    Err(Refusal::BadSignature)
                }
            }
            Signer::Device(id) => id.clone(),
        };
        let r = mc.devices.get(&signer).ok_or(Refusal::UnknownSigner)?;
        if !s.verify(&r.public) {
            return Err(Refusal::BadSignature);
        }
        let (revoked, countersigned) = (r.revoked.is_some(), r.countersigned);
        let current = s.body.admission == r.admission;
        if let Some(before) = self.counted_before(host, &s) {
            return before.map(Accepted::Countersigned);
        }
        let mc = &self.members[&member];
        if revoked {
            return Err(Refusal::SignerRevoked);
        }
        if !countersigned {
            return Err(Refusal::UnknownSigner);
        }
        if !current {
            return Err(Refusal::WrongAdmission);
        }
        if let Some(at) = mc.pending_on(&signer) {
            if mc.pending[at].held.iter().any(|h| h.hash() == s.hash()) {
                return Ok(Accepted::Held);
            }
        }
        if let Claim::Add { device, .. } = &s.body.claim {
            if !device.is_valid() {
                return Err(Refusal::BadKey);
            }
            if mc.devices.contains_key(&device.id()) {
                return Err(Refusal::AlreadyInChain);
            }
        }
        if let Some(at) = mc.pending_on(&signer) {
            let stored = self.number();
            let mc = self.members.get_mut(&member).expect("checked");
            if let Claim::Add {
                device,
                name,
                added_at,
            } = &s.body.claim
            {
                mc.devices.insert(
                    device.id(),
                    Record {
                        public: device.clone(),
                        name: name.clone(),
                        added_by: Some(signer.clone()),
                        added_at: *added_at,
                        stored,
                        countersigned: false,
                        held: true,
                        revoked: None,
                        admission: new_admission(),
                    },
                );
            }
            mc.pending[at].held.push(s);
            return Ok(Accepted::Held);
        }
        match &s.body.claim {
            Claim::Add {
                device,
                name,
                added_at,
            } => {
                let stored = self.number();
                let admission = new_admission();
                let mc = self.members.get_mut(&member).expect("checked");
                mc.devices.insert(
                    device.id(),
                    Record {
                        public: device.clone(),
                        name: name.clone(),
                        added_by: Some(signer.clone()),
                        added_at: *added_at,
                        stored,
                        countersigned: true,
                        held: false,
                        revoked: None,
                        admission: admission.clone(),
                    },
                );
                let counted = Counted::Add {
                    device: device.clone(),
                    added_by: Some(signer),
                    admission,
                    waiting: Vec::new(),
                };
                let hash = s.hash();
                Ok(Accepted::Countersigned(self.countersign(
                    host,
                    &member,
                    Some(hash),
                    counted,
                )))
            }
            Claim::Revoke { .. } => self.store_revocation(host, s),
        }
    }

    fn store_revocation(&mut self, host: &DeviceKey, s: Statement) -> Result<Accepted, Refusal> {
        let Claim::Revoke { target, keep, .. } = &s.body.claim else {
            return Err(Refusal::UnknownTarget);
        };
        let mc = self.members.get(&s.body.member).ok_or(Refusal::NoChain)?;
        let hash = s.hash();
        if let Some(p) = mc.pending.iter().find(|p| p.statement.hash() == hash) {
            return Ok(Accepted::NeedsConfirmation(self.decision(p)));
        }
        if mc.devices.get(target).is_none_or(|r| r.revoked.is_some()) {
            return Err(Refusal::UnknownTarget);
        }
        if s.signer_id() == Some(target.as_str()) && !keep.is_empty() {
            return Err(Refusal::SelfRevocationResigns);
        }
        let stored = self.number();
        let mc = self.members.get_mut(&s.body.member).expect("checked");
        mc.pending.push(Pending {
            statement: s.clone(),
            stored,
            held: Vec::new(),
        });
        self.countersign_revocation(host, &s, None)
    }

    /// The host's own revocation of one of `member`'s devices, keeping `keep` of its subtree. For
    /// a device already revoked, with nothing more to revoke, the countersignature that did it once
    /// more: the first may never have reached the member's devices.
    pub fn host_revoke(
        &mut self,
        host: &DeviceKey,
        member: &str,
        target: &str,
        keep: Vec<String>,
        now: u64,
    ) -> Result<Countersign, Refusal> {
        let mc = self.members.get(member).ok_or(Refusal::NoChain)?;
        let listed = self.live_subtree(mc, target);
        let gone = mc.devices.get(target).is_some_and(|r| r.revoked.is_some());
        if gone && listed.iter().all(|id| keep.contains(id)) {
            if let Some(at) = mc.log.iter().rposition(|l| l.revokes(target)) {
                return (self.revocation_again(host, member, at)).ok_or(Refusal::UnknownTarget);
            }
        }
        let body = Body {
            room: self.room.clone(),
            member: member.into(),
            chain: mc.chain.clone(),
            admission: String::new(),
            claim: Claim::Revoke {
                target: target.into(),
                keep,
                listed,
                at: now,
            },
        };
        match self.accept(host, Statement::by_host(host, body))? {
            Accepted::Countersigned(c) => Ok(c),
            _ => unreachable!("the owner's own revocation needs no confirmation"),
        }
    }

    fn decision(&self, p: &Pending) -> Decision {
        let mc = &self.members[&p.statement.body.member];
        let Claim::Revoke { target, .. } = &p.statement.body.claim else {
            unreachable!("only revocations wait");
        };
        Decision {
            revocation: p.statement.clone(),
            subtree: self
                .live_subtree(mc, target)
                .into_iter()
                .map(|id| {
                    let r = &mc.devices[&id];
                    SubtreeRow {
                        name: r.name.clone(),
                        added_at: r.added_at,
                        added_by: self.adder(mc, &id).map(Into::into),
                        after_removal: r.held,
                        id,
                    }
                })
                .collect(),
            held: p.held.clone(),
        }
    }

    /// The revocations of `member`'s devices waiting for the host, each with what it holds; two
    /// devices that revoke each other come back as one.
    pub fn decisions(&self, member: &str) -> Vec<Decision> {
        self.members
            .get(member)
            .map(|mc| mc.pending.iter().map(|p| self.decision(p)).collect())
            .unwrap_or_default()
    }

    /// Countersign the stored revocation `s`. Without `confirmed`, only the host's own and a
    /// plain self-revocation (one that names only its own device, which added no device still
    /// live) go through; any other comes back as the decision the host's dialog shows.
    pub fn countersign_revocation(
        &mut self,
        host: &DeviceKey,
        s: &Statement,
        confirmed: Option<Confirmation>,
    ) -> Result<Accepted, Refusal> {
        let member = s.body.member.clone();
        let hash = s.hash();
        let mc = self.members.get(&member).ok_or(Refusal::NoChain)?;
        let at = mc
            .pending
            .iter()
            .position(|p| p.statement.hash() == hash)
            .ok_or(Refusal::NotPending)?;
        let Claim::Revoke {
            target,
            keep,
            listed,
            ..
        } = &s.body.claim
        else {
            return Err(Refusal::NotPending);
        };
        let live = self.live_subtree(mc, target);
        let by_itself = s.signer_id() == Some(target.as_str());
        let plain = by_itself && keep.is_empty() && listed.is_empty() && live.is_empty();
        let Some(confirmed) =
            confirmed.or((s.signer == Signer::Host || plain).then(Confirmation::default))
        else {
            return Ok(Accepted::NeedsConfirmation(self.decision(&mc.pending[at])));
        };
        let mut kept: BTreeSet<String> = if by_itself {
            confirmed.keep.into_iter().collect()
        } else if confirmed.keep.is_empty() {
            keep.iter().cloned().collect()
        } else {
            return Err(Refusal::KeptSetIsTheStatements);
        };
        // A signer inside the target's subtree signs the statement, so it stays.
        if let Some(signer) = s.signer_id() {
            if signer != target {
                kept.insert(signer.into());
            }
        }
        let mut revoked = vec![target.clone()];
        let mut stays = Vec::new();
        for id in live {
            if kept.contains(&id) && !mc.devices[&id].held {
                stays.push(id);
            } else {
                revoked.push(id);
            }
        }
        let number = self.next + 1;
        let mc = self.members.get_mut(&member).expect("checked");
        mc.pending.remove(at);
        for id in &revoked {
            if let Some(r) = mc.devices.get_mut(id) {
                r.revoked = Some(number);
            }
        }
        // Another device's revocation of one of these has nothing left to decide.
        mc.pending.retain(|p| {
            !matches!(&p.statement.body.claim, Claim::Revoke { target, .. } if revoked.contains(target))
        });
        // Nor is an addition of one of these countersigned after its revocation.
        self.drop_unsigned(|b| {
            b.member == member && b.added().is_some_and(|(_, id)| revoked.contains(&id))
        });
        let counted = Counted::Revoke {
            revoked,
            kept: stays,
        };
        Ok(Accepted::Countersigned(self.countersign(
            host,
            &member,
            Some(hash),
            counted,
        )))
    }

    /// The host declines a waiting revocation: what its target signed meanwhile counts after
    /// all, in the order it arrived.
    pub fn decline(&mut self, host: &DeviceKey, s: &Statement) -> Result<Vec<Accepted>, Refusal> {
        let hash = s.hash();
        let mc = self
            .members
            .get_mut(&s.body.member)
            .ok_or(Refusal::NoChain)?;
        let at = mc
            .pending
            .iter()
            .position(|p| p.statement.hash() == hash)
            .ok_or(Refusal::NotPending)?;
        let Claim::Revoke { target, .. } = &mc.pending[at].statement.body.claim else {
            return Err(Refusal::NotPending);
        };
        let target = target.clone();
        let p = mc.pending.remove(at);
        let declined = Counted::Decline {
            target,
            revocation: hash.clone(),
        };
        let mut out = vec![Accepted::Countersigned(self.countersign(
            host,
            &s.body.member,
            Some(hash),
            declined,
        ))];
        for h in p.held {
            if let Claim::Add { device, .. } = &h.body.claim {
                let mc = self.members.get_mut(&s.body.member).expect("checked");
                if mc.devices.get(&device.id()).is_some_and(|r| r.held) {
                    mc.devices.remove(&device.id());
                }
            }
            if let Ok(a) = self.accept(host, h) {
                out.push(a);
            }
        }
        Ok(out)
    }

    /// The host's device key changed (K2a): countersign again, under the next generation and
    /// `host`, what this room file says was countersigned, never copies fetched from the relay.
    pub fn rekey(&mut self, host: &DeviceKey) -> Vec<Countersign> {
        self.generation += 1;
        self.next = 0;
        let mut out = Vec::new();
        let members: Vec<String> = self.members.keys().cloned().collect();
        for member in members {
            let log = std::mem::take(&mut self.members.get_mut(&member).expect("listed").log);
            for l in log {
                out.push(self.countersign(host, &member, l.statement, l.counted));
            }
        }
        out
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ignored {
    /// Not signed by the host key this device pinned.
    NotTheHost,
    BadSignature,
    /// Another room, member or chain id.
    NotThisChain,
    /// Under a host key generation this device has moved past.
    Superseded,
}

/// A device a [`MemberView`] trusts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Trusted {
    public: DevicePublic,
    admission: String,
    /// The number of the countersignature that says so: an earlier addition changes nothing. A
    /// revocation counts whatever its number, so one from before a readmission, delivered late,
    /// drops the device here.
    number: u64,
}

/// A member device's view of its own member's chain: only what the pinned host countersigned.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemberView {
    pub room: String,
    pub member: String,
    pub chain: String,
    /// The host's Ed25519 key, pinned on first receipt (K2a).
    pub host: String,
    pub generation: u64,
    trusted: BTreeMap<String, Trusted>,
    revoked: BTreeSet<String>,
    /// Revocations a trusted device of this member signed, by hash, with their targets: nothing
    /// more a target signs is accepted here until the host declines that revocation.
    refused: BTreeMap<String, String>,
    /// Revocations the host declined, by hash: delivered again, they change nothing here.
    declined: BTreeSet<String>,
    /// Revocations the host said it still decides on when it let their signer back in, by hash,
    /// with that signer. They count here even while the signer itself doesn't.
    waiting: BTreeMap<String, DevicePublic>,
}

impl MemberView {
    /// Pin `host` and `chain` from a key hand-over the device has checked (Admit, K3 or K4).
    /// The only other way to change them is [`MemberView::repin`].
    pub fn pin(room: &str, member: &str, chain: &str, host: &str) -> MemberView {
        MemberView {
            room: room.into(),
            member: member.into(),
            chain: chain.into(),
            host: host.into(),
            generation: 0,
            trusted: BTreeMap::new(),
            revoked: BTreeSet::new(),
            refused: BTreeMap::new(),
            declined: BTreeSet::new(),
            waiting: BTreeMap::new(),
        }
    }

    /// After a K4 code check pinned a new host key: start over under it.
    pub fn repin(&mut self, chain: &str, host: &str, generation: u64) {
        *self = MemberView {
            generation,
            ..MemberView::pin(&self.room, &self.member, chain, host)
        };
    }

    pub fn apply(&mut self, c: &Countersign) -> Result<(), Ignored> {
        let b = &c.body;
        if b.host != self.host {
            return Err(Ignored::NotTheHost);
        }
        let host = DevicePublic {
            sign: self.host.clone(),
            kx: String::new(),
        };
        if !host.verify(COUNTERSIGN, &Countersign::bytes(b), &c.sig) {
            return Err(Ignored::BadSignature);
        }
        if b.room != self.room || b.member != self.member || b.chain != self.chain {
            return Err(Ignored::NotThisChain);
        }
        if b.generation < self.generation {
            return Err(Ignored::Superseded);
        }
        if b.generation > self.generation {
            self.generation = b.generation;
            self.trusted.clear();
            self.revoked.clear();
            self.waiting.clear();
        }
        match &b.counted {
            Counted::Add {
                device,
                admission,
                waiting,
                ..
            } => {
                for hash in waiting {
                    self.waiting.insert(hash.clone(), device.clone());
                }
                let id = device.id();
                let newer = self.trusted.get(&id).is_none_or(|t| t.number <= b.number);
                if newer && !self.revoked.contains(&id) {
                    let trusted = Trusted {
                        public: device.clone(),
                        admission: admission.clone(),
                        number: b.number,
                    };
                    self.trusted.insert(id, trusted);
                }
            }
            Counted::Revoke { revoked, .. } => {
                for id in revoked {
                    self.trusted.remove(id);
                    self.revoked.insert(id.clone());
                }
                // A refusal of a device now revoked has nothing left to wait for.
                self.refused.retain(|_, t| !revoked.contains(t));
            }
            Counted::Decline { revocation, .. } => {
                self.refused.remove(revocation);
                self.declined.insert(revocation.clone());
            }
        }
        Ok(())
    }

    /// A revocation one of this member's trusted devices signed: it holds here at once.
    pub fn note_revocation(&mut self, s: &Statement) -> bool {
        let heeded = s.signer_id().is_some_and(|id| self.accepts_from(id));
        (heeded || self.still_waits(s)) && self.note_chain_revocation(s)
    }

    /// [`MemberView::note_revocation`], also when a revocation of its signer waits for the host.
    pub fn note_chain_revocation(&mut self, s: &Statement) -> bool {
        let (Some(signer), Claim::Revoke { target, keep, .. }) = (s.signer_id(), &s.body.claim)
        else {
            return false;
        };
        if signer == target && !keep.is_empty() {
            return false;
        }
        let hash = s.hash();
        let ok = !self.declined.contains(&hash)
            && !self.revoked.contains(target)
            && s.body.room == self.room
            && s.body.member == self.member
            && s.body.chain == self.chain
            && (self.signed(s, signer) || self.still_waits(s));
        if ok {
            self.refused.insert(hash, target.clone());
        }
        ok
    }

    /// Whether `s` is one of the revocations the host named as waiting when it let their signer
    /// back in.
    fn still_waits(&self, s: &Statement) -> bool {
        self.waiting
            .get(&s.hash())
            .is_some_and(|by| s.signer_id() == Some(by.id().as_str()) && s.verify(by))
    }

    /// Whether `s` is `signer`'s own, signed under the admission this view knows.
    pub(crate) fn signed(&self, s: &Statement, signer: &str) -> bool {
        s.signer_id() == Some(signer)
            && (self.trusted.get(signer))
                .is_some_and(|t| t.admission == s.body.admission && s.verify(&t.public))
    }

    /// `me`'s statement for this chain, under its current admission; None when this view takes
    /// nothing from it.
    pub fn sign(&self, me: &DeviceKey, claim: Claim) -> Option<Statement> {
        let id = me.id();
        let t = self.trusted.get(&id).filter(|_| self.accepts_from(&id))?;
        let body = Body {
            room: self.room.clone(),
            member: self.member.clone(),
            chain: self.chain.clone(),
            admission: t.admission.clone(),
            claim,
        };
        Some(Statement::sign(me, body))
    }

    /// The host has countersigned this device in and not revoked it.
    pub fn trusts(&self, id: &str) -> bool {
        self.trusted.contains_key(id)
    }

    /// A device this view trusts and takes statements from, with its public keys.
    pub fn accepted(&self, id: &str) -> Option<&DevicePublic> {
        let trusted = self.trusted.get(id).filter(|_| self.accepts_from(id))?;
        Some(&trusted.public)
    }

    /// Whether `id` is revoked in this chain, or a trusted device's revocation of it waits for
    /// the host.
    pub fn refuses(&self, id: &str) -> bool {
        self.revoked.contains(id) || self.refused.values().any(|t| t == id)
    }

    /// Whether this device takes statements signed by `id`.
    pub fn accepts_from(&self, id: &str) -> bool {
        self.trusts(id) && !self.refused.values().any(|t| t == id)
    }
}

pub mod code;
pub mod epochs;
pub mod link;
pub mod numbers;

#[cfg(test)]
mod tests;
