//! The six-digit code two screens compare before a key is handed to a new device
//! (docs/superpowers/specs/2026-12-16-device-sealed-room-key-design.md, §4 "the code exchange",
//! K3 and K4).
//!
//! A code is 20 bits, so a relay that saw a device's public keys could otherwise try key pairs of
//! its own offline until one gave the same code. The exchange makes it commit first: the new
//! device sends `H(context, its keys, nonce_new)`; the other side (the old device in K3, the host
//! in K4) answers with its own keys and a random `nonce_other`; only then does the new device
//! reveal its keys and `nonce_new`. Both sides derive the code from both devices' keys and both
//! nonces, so a relay that swaps in keys of its own had to commit before it saw `nonce_other`, and
//! gets one guess in a million per exchange.
//!
//! The side that shows a mismatch counts it: after 3 within an hour it refuses every exchange for
//! that person for an hour, whatever device key the next one names, since a relay can make a new
//! key for every try. The count is read again when the person confirms a code, so exchanges a
//! relay opened before the third mismatch can't be confirmed after it. Times are this Mac's own
//! clock, never one a frame carries. [`Mismatches`] is the count itself, for a room file to keep (K4);
//! [`KeptMismatches`] keeps it in its own Keychain item (K3), so a restart doesn't reset it.

use super::{decode32, hash, random, DevicePublic, Vault, B64};
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use std::collections::BTreeMap;

pub mod ends;

const COMMIT: &[u8] = b"yoke-code-commit-v1\0";
const CODE: &[u8] = b"yoke-code-v1";

/// What a side shows when the two codes differ.
pub const MISMATCH: &str = "The codes don't match. Someone may be in the way.";
/// Mismatches within [`WINDOW_MS`] that close exchanges for a person.
pub const MISMATCHES_MAX: usize = 3;
/// How long mismatches count, and how long exchanges stay closed after the last one.
pub const WINDOW_MS: u64 = 60 * 60 * 1000;

/// The Keychain service of the mismatch count of Link a device: never the device key's item.
pub const SERVICE: &str = "is.yoke.app.device.links";
/// The same in development builds.
pub const DEV_SERVICE: &str = "is.yoke.app.dev.device.links";

/// Why an exchange stopped. None of them says anything about a key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refused {
    /// 3 mismatches within the hour: no exchange for this person until `until` (ms).
    Locked { until: u64 },
    /// The mismatch count couldn't be read or written: no exchange until it can.
    Unreadable,
    /// A key or nonce that doesn't decode.
    Malformed,
    /// The revealed keys and nonce aren't what the new device committed to.
    NotCommitted,
    /// This side has answered as many commits as it will.
    TooMany,
}

/// The new device's first message: a hash of its keys and nonce, nothing else.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Commit {
    pub commit: String,
}

/// The other side's answer: its own keys, which go into the code, and its nonce.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Answer {
    pub keys: DevicePublic,
    pub nonce: String,
}

/// The new device's keys and nonce, sent only once it holds the answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reveal {
    pub keys: DevicePublic,
    pub nonce: String,
}

fn commitment(context: &str, keys: &DevicePublic, nonce: &[u8; 32]) -> String {
    let h = hash(&[
        COMMIT,
        context.as_bytes(),
        b"\0",
        keys.sign.as_bytes(),
        b"\0",
        keys.kx.as_bytes(),
        b"\0",
        nonce,
    ]);
    B64.encode(h)
}

/// The code from both devices' keys and both nonces, as six digits.
fn code(
    context: &str,
    new: &DevicePublic,
    other: &DevicePublic,
    nonce_new: &[u8; 32],
    nonce_other: &[u8; 32],
) -> Option<String> {
    let keys = [&new.sign, &new.kx, &other.sign, &other.kx].map(|k| decode32(k));
    let mut ikm = Vec::with_capacity(4 * 32 + 64);
    for k in keys {
        ikm.extend_from_slice(&k?);
    }
    ikm.extend_from_slice(nonce_new);
    ikm.extend_from_slice(nonce_other);
    let mut out = [0u8; 8];
    hkdf::Hkdf::<sha2::Sha256>::new(Some(context.as_bytes()), &ikm)
        .expand(CODE, &mut out)
        .expect("8 bytes is a valid HKDF-SHA256 length");
    Some(format!("{:06}", u64::from_be_bytes(out) % 1_000_000))
}

/// Names the hand-over transfer of this exchange: the first 16 bytes of SHA-256 over both devices'
/// public keys and both nonces, so both sides know it without being told, and a new code always
/// means a new one.
fn transfer(
    new: &DevicePublic,
    other: &DevicePublic,
    nonce_new: &[u8; 32],
    nonce_other: &[u8; 32],
) -> Option<String> {
    let [a, b, c, d] = [&new.sign, &new.kx, &other.sign, &other.kx].map(|k| decode32(k));
    let h = hash(&[&a?, &b?, &c?, &d?, nonce_new, nonce_other]);
    Some(B64.encode(&h[..16]))
}

/// The keys both screens' codes cover. Whatever is later signed in the exchange's name must be
/// signed by `other.sign` (for the new device) or name `new` (for the other side).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Compared {
    /// What the exchange was for, as both sides named it: the code covers it too.
    pub context: String,
    pub code: String,
    /// The id of the hand-over transfer this code allows (K3).
    pub transfer: String,
    pub new: DevicePublic,
    pub other: DevicePublic,
}

/// The new device's side, from its commit to the code. No Debug: it holds the nonce.
pub struct Newcomer {
    context: String,
    keys: DevicePublic,
    nonce: [u8; 32],
}

impl Newcomer {
    /// Starts an exchange: `context` names what it is for (the person, for K3; the room and
    /// member, for K4) and goes into the commitment and the code.
    pub fn start(context: &str, keys: DevicePublic) -> (Newcomer, Commit) {
        let nonce = random();
        let commit = Commit {
            commit: commitment(context, &keys, &nonce),
        };
        let me = Newcomer {
            context: context.into(),
            keys,
            nonce,
        };
        (me, commit)
    }

    /// Takes the other side's answer: what to reveal, and the code this screen shows. The other
    /// side's keys come only from [`Shown::confirmed`], once the person says the codes match:
    /// until then nothing they signed may be taken. `subject` is who a mismatch counts against.
    pub fn answered(self, answer: &Answer, subject: &str) -> Result<(Reveal, Shown), Refused> {
        let theirs = nonce(&answer.nonce)?;
        let code = code(
            &self.context,
            &self.keys,
            &answer.keys,
            &self.nonce,
            &theirs,
        )
        .ok_or(Refused::Malformed)?;
        let reveal = Reveal {
            keys: self.keys.clone(),
            nonce: B64.encode(self.nonce),
        };
        let compared = Compared {
            context: self.context,
            code,
            transfer: transfer(&self.keys, &answer.keys, &self.nonce, &theirs)
                .ok_or(Refused::Malformed)?,
            new: self.keys,
            other: answer.keys.clone(),
        };
        let shown = Shown {
            subject: subject.into(),
            compared,
        };
        Ok((reveal, shown))
    }
}

fn nonce(s: &str) -> Result<[u8; 32], Refused> {
    decode32(s).ok_or(Refused::Malformed)
}

/// The other side, from a commit to the code. No Debug: it holds the nonce.
pub struct Answerer {
    context: String,
    subject: String,
    commit: String,
    keys: DevicePublic,
    nonce: [u8; 32],
}

impl Answerer {
    /// Answers a commit for `subject` (the person whose mismatches count) with `keys`, this
    /// side's own; refused while that person's exchanges are closed.
    pub fn answer(
        context: &str,
        subject: &str,
        commit: &Commit,
        keys: DevicePublic,
        count: &dyn Count,
        now: u64,
    ) -> Result<(Answerer, Answer), Refused> {
        if decode32(&commit.commit).is_none() || !keys.is_valid() {
            return Err(Refused::Malformed);
        }
        if let Some(until) = count.closed_until(subject, now)? {
            return Err(Refused::Locked { until });
        }
        let nonce = random();
        let answer = Answer {
            keys: keys.clone(),
            nonce: B64.encode(nonce),
        };
        let me = Answerer {
            context: context.into(),
            subject: subject.into(),
            commit: commit.commit.clone(),
            keys,
            nonce,
        };
        Ok((me, answer))
    }

    /// Checks the reveal against the commit and gives the code this screen shows.
    pub fn revealed(self, reveal: &Reveal) -> Result<Shown, Refused> {
        let theirs = nonce(&reveal.nonce)?;
        if commitment(&self.context, &reveal.keys, &theirs) != self.commit {
            return Err(Refused::NotCommitted);
        }
        let code = code(
            &self.context,
            &reveal.keys,
            &self.keys,
            &theirs,
            &self.nonce,
        )
        .ok_or(Refused::Malformed)?;
        Ok(Shown {
            subject: self.subject,
            compared: Compared {
                context: self.context,
                code,
                transfer: transfer(&reveal.keys, &self.keys, &theirs, &self.nonce)
                    .ok_or(Refused::Malformed)?,
                new: reveal.keys.clone(),
                other: self.keys,
            },
        })
    }
}

/// A code on either side's screen, waiting for the person to say whether it matches.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Shown {
    subject: String,
    compared: Compared,
}

impl Shown {
    /// The six digits this screen shows. The keys come only from [`Shown::confirmed`].
    pub fn code(&self) -> &str {
        &self.compared.code
    }

    /// Whether the new device's keys are `keys`.
    pub(crate) fn is_for(&self, keys: &DevicePublic) -> bool {
        self.compared.new == *keys
    }

    /// What the code covers, before the person has said it matches: enough to end the link with the
    /// other side, and never to take or give a key.
    pub(super) fn unconfirmed(&self) -> &Compared {
        &self.compared
    }

    /// The person said the codes match: the new device's keys, which may now be signed in,
    /// unless that person's exchanges closed while this one was open.
    pub fn confirmed(self, count: &dyn Count, now: u64) -> Result<Compared, Refused> {
        if let Some(until) = count.closed_until(&self.subject, now)? {
            return Err(Refused::Locked { until });
        }
        Ok(self.compared)
    }

    /// The person said they don't: counted against `subject`, and nothing goes on.
    pub fn mismatched(self, count: &mut dyn Count, now: u64) -> Result<(), Refused> {
        count.note(&self.subject, now)
    }
}

/// A person's mismatches, wherever they are kept.
pub trait Count {
    /// When exchanges for `subject` open again, if they are closed at `now`.
    fn closed_until(&self, subject: &str, now: u64) -> Result<Option<u64>, Refused>;
    /// Notes one mismatch for `subject` at `now`.
    fn note(&mut self, subject: &str, now: u64) -> Result<(), Refused>;
}

/// Each person's mismatches within the last hour, and when their exchanges open again.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Mismatches {
    people: BTreeMap<String, Person>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Person {
    at: Vec<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    until: Option<u64>,
}

impl Count for Mismatches {
    fn closed_until(&self, subject: &str, now: u64) -> Result<Option<u64>, Refused> {
        Ok(self
            .people
            .get(subject)
            .and_then(|p| p.until)
            .filter(|&until| now < until))
    }

    fn note(&mut self, subject: &str, now: u64) -> Result<(), Refused> {
        let p = self.people.entry(subject.into()).or_default();
        // A mismatch dated after `now` still counts: the clock went back, not the mismatch.
        p.at.retain(|&t| t > now || now - t < WINDOW_MS);
        p.at.push(now);
        if p.at.len() >= MISMATCHES_MAX {
            p.until = Some(p.until.unwrap_or(0).max(now.saturating_add(WINDOW_MS)));
            p.at.clear();
        }
        // Drop people whose last mismatch and closing are both over.
        self.people
            .retain(|_, p| !p.at.is_empty() || p.until.is_some_and(|until| now < until));
        Ok(())
    }
}

/// [`Mismatches`] kept in a Keychain item, read again at every check, so a restart doesn't reset
/// it. An item that can't be read, or a mismatch that couldn't be saved, closes every exchange
/// until it can: a count that may be low is never trusted. A mismatch not saved yet lives in this
/// value alone, so keep one for as long as the app runs.
pub struct KeptMismatches<V: Vault> {
    vault: V,
    /// Mismatches noted but not written yet, each with its time: every check tries again.
    pending: RefCell<Vec<(String, u64)>>,
}

impl<V: Vault> KeptMismatches<V> {
    pub fn new(vault: V) -> KeptMismatches<V> {
        KeptMismatches {
            vault,
            pending: RefCell::default(),
        }
    }

    fn read(&self) -> Result<Mismatches, Refused> {
        match self.vault.get().map_err(|e| unreadable("read", &e))? {
            None => Ok(Mismatches::default()),
            Some(bytes) => serde_json::from_slice(&bytes)
                .map_err(|_| unreadable("parse", "not a mismatch count")),
        }
    }

    /// The saved count with every pending mismatch written into it.
    fn saved(&self) -> Result<Mismatches, Refused> {
        let mut m = self.read()?;
        let mut pending = self.pending.borrow_mut();
        if pending.is_empty() {
            return Ok(m);
        }
        for (subject, at) in pending.iter() {
            m.note(subject, *at)?;
        }
        let bytes = serde_json::to_vec(&m).expect("the count serializes");
        self.vault
            .set(&bytes)
            .map_err(|e| unreadable("write", &e))?;
        pending.clear();
        Ok(m)
    }
}

/// Logs why the kept count failed, which the refusal doesn't carry.
fn unreadable(step: &str, why: &str) -> Refused {
    eprintln!("[device-links] mismatch count {step} failed: {why}");
    Refused::Unreadable
}

impl<V: Vault> Count for KeptMismatches<V> {
    fn closed_until(&self, subject: &str, now: u64) -> Result<Option<u64>, Refused> {
        self.saved()?.closed_until(subject, now)
    }

    fn note(&mut self, subject: &str, now: u64) -> Result<(), Refused> {
        self.pending.get_mut().push((subject.into(), now));
        self.saved().map(|_| ())
    }
}

#[cfg(test)]
mod tests;
