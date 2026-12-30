//! The old Mac's side of the hand-over transfer (K3, §12): it opens the transfer once its person
//! confirms, then answers the new Mac's signed asks. Each hand-over is made for its ask, after the
//! room's device chain has been read.

use super::transfer::*;
use super::{HandOver, Held as Room, LinkRefusal};
use crate::device::code::{Compared, Shown};
use crate::device::B64;
use base64::Engine;
use serde_json::{json, Value};

/// The answer on its way: what is still to send, in order.
struct Sending {
    left: std::collections::VecDeque<(&'static str, Value)>,
}

pub struct OldMac {
    link: Link,
    /// The new Mac's name, as the person gives it.
    name: String,
    /// The projects, fixed when the person confirms, and how the new Mac says each stands.
    list: Vec<Entry>,
    states: Vec<State>,
    open: Option<String>,
    /// When the relay took the Open.
    opened: Option<u64>,
    /// The last ask acted on, and when.
    n: u64,
    heard: u64,
    sending: Option<Sending>,
}

impl OldMac {
    /// From the moment this Mac shows the code.
    pub fn new(shown: Shown, now: u64) -> OldMac {
        OldMac {
            link: Link::new(Side::Old, shown, now),
            name: String::new(),
            list: Vec::new(),
            states: Vec::new(),
            open: None,
            opened: None,
            n: 0,
            heard: now,
            sending: None,
        }
    }

    /// The person pressed Confirm, naming the new Mac. False when it came too late or can't be
    /// taken, or there are more projects than a list holds.
    pub fn confirm(&mut self, c: &mut Ctx, name: &str) -> bool {
        if !self.link.same_account(c) {
            return self.stop(c, Over::Cancelled);
        }
        if !self.link.confirm(c) {
            return false;
        }
        let Ok(ids) = c.rooms.ids() else {
            self.link.end(c, Over::Unreadable, None);
            return false;
        };
        if ids.len() > PROJECTS_MAX {
            self.link.end(c, Over::TooManyProjects, None);
            return false;
        }
        // A room whose file can't be read stays in the list: its answer says it can't be checked.
        self.list = ids
            .into_iter()
            .map(|room| {
                let held = c.rooms.load(&room).ok().flatten();
                let relay = held.map_or_else(|| c.wire.base(), |h| h.relay);
                // Longer than any relay this app goes to: the page must fit in a chunk.
                let relay = if relay.len() > 300 {
                    String::new()
                } else {
                    relay
                };
                Entry { room, relay }
            })
            .collect();
        self.states = vec![State::Waiting; self.list.len()];
        self.name = name.into();
        self.heard = c.now;
        self.open = Some(sign(
            c.me,
            &Open {
                names: self.link.names.clone(),
                pages: self.list.len().div_ceil(PAGE),
                projects: self.list.len(),
            },
        ));
        true
    }

    /// The person said the codes don't match.
    pub fn mismatch(&mut self, c: &mut Ctx) {
        self.link.end(c, Over::Mismatch, None);
    }

    /// Cancel, quitting, sign-out, and the person removing the new Mac. Tick on until
    /// [`OldMac::done`], or once when quitting.
    pub fn cancel(&mut self, c: &mut Ctx) {
        self.sending = None;
        self.link.end(c, Over::Cancelled, None);
    }

    pub fn done(&self) -> bool {
        self.link.done()
    }

    pub fn view(&self, now: u64) -> View {
        let over = self.link.over().cloned();
        let rows = self.list.iter().zip(&self.states).map(|(e, s)| Row {
            room: Some(e.room.clone()),
            // Nothing is on its way once the link is over.
            state: match s {
                State::Copying if over.is_some() => State::Waiting,
                s => *s,
            },
            chunks: None,
        });
        let quiet = self.sending.is_none() && now.saturating_sub(self.heard) >= QUIET_MS;
        View {
            rows: rows.collect(),
            copied: self.states.iter().filter(|s| **s == State::Copied).count(),
            no_list: self.open.is_none(),
            met: self.n > 0,
            list_failed: over.is_some() && self.states.contains(&State::Unlisted),
            waiting: over.is_none() && self.link.confirmed().is_some() && quiet,
            over,
        }
    }

    fn heed(&mut self, marks: Option<&str>) {
        if let Some(states) = marks.and_then(|m| states(m, self.list.len())) {
            self.states = states;
        }
    }

    fn stop(&mut self, c: &mut Ctx, over: Over) -> bool {
        self.sending = None;
        self.link.stop(c, over);
        false
    }

    /// One step. True when there is more to do at once.
    pub fn tick(&mut self, c: &mut Ctx) -> bool {
        if c.wire.stopped() {
            return false;
        }
        if !self.link.same_account(c) {
            self.stop(c, Over::Cancelled);
        }
        if !self.link.runs(c) {
            return false;
        }
        let since = self.link.confirmed().map(|(_, at)| at);
        match (self.opened, since) {
            (Some(at), _) if c.now >= at.saturating_add(TRANSFER_MS) => {
                return self.stop(c, Over::Expired);
            }
            (None, Some(at)) if c.now >= at.saturating_add(CONFIRM_MS) => {
                self.link.end(c, Over::NoOpen, None);
                return true;
            }
            _ => {}
        }
        let Ok(held) = c.wire.read(&self.link.names.transfer, self.n, 0) else {
            return false;
        };
        if let Some(end) = self.link.other_end(&held) {
            self.heed(end.states.as_deref());
            let over = if end.finished {
                Over::Finished
            } else {
                Over::ByOther
            };
            return self.stop(c, over);
        }
        if since.is_none() {
            return false;
        }
        if self.opened.is_none() {
            return self.send_open(c);
        }
        if held.open.is_none() {
            return self.stop(c, Over::Expired);
        }
        if let Some(ask) = self.asked(&held) {
            self.n = ask.n;
            self.heard = c.now;
            self.heed(Some(&ask.states));
            self.sending = self.answer(c, &ask);
            return true;
        }
        self.send_next(c)
    }

    fn send_open(&mut self, c: &mut Ctx) -> bool {
        let body = json!({ "record": self.open });
        match c.wire.write(&self.link.names.transfer, "open", body) {
            Ok(()) => {
                self.opened = Some(c.now);
                true
            }
            Err(Fail::TooMany) => self.stop(c, Over::TooManyTries),
            Err(Fail::Ended) => self.stop(c, Over::Expired),
            Err(_) => false,
        }
    }

    /// A signed ask numbered above the last one acted on.
    fn asked(&self, held: &Held) -> Option<Ask> {
        let names = &self.link.names;
        let ask: Ask = read(&held.ask.as_ref()?.record, &names.new, names)?;
        (ask.n > self.n).then_some(ask)
    }

    fn send_next(&mut self, c: &mut Ctx) -> bool {
        let Some((kind, body)) = self.sending.as_ref().and_then(|s| s.left.front()) else {
            self.sending = None;
            return false;
        };
        match c.wire.write(&self.link.names.transfer, kind, body.clone()) {
            Ok(()) => {
                if let Some(s) = &mut self.sending {
                    s.left.pop_front();
                }
                self.heard = c.now;
                true
            }
            // A newer ask took its place.
            Err(Fail::Stale) => {
                self.sending = None;
                true
            }
            // An ended or missing transfer is for the next read to tell, with who ended it.
            Err(_) => false,
        }
    }

    fn answer(&self, c: &mut Ctx, ask: &Ask) -> Option<Sending> {
        let (compared, _) = self.link.confirmed()?;
        let content = match ask.want {
            Want::Nothing => return None,
            Want::Page(p) => {
                let page = self.list.chunks(PAGE).nth(p)?;
                Ok(B64.encode(serde_json::to_vec(page).ok()?))
            }
            Want::Project(i) => self.hand_over(c, compared, self.list.get(i)?),
        };
        let (given, text) = match content {
            Ok(text) if text.len() <= CHUNKS_MAX * CHUNK_MAX => {
                let given = Given::Content {
                    length: text.len(),
                    chunks: text.len().div_ceil(CHUNK_MAX),
                    sha256: sha256(&text),
                };
                (given, text)
            }
            Ok(_) => (Given::Without(Without::Host), String::new()),
            Err(why) => (Given::Without(why), String::new()),
        };
        let chunks: Vec<&str> = (text.as_bytes().chunks(CHUNK_MAX))
            .map(|b| std::str::from_utf8(b).expect("base64url"))
            .collect();
        let record = sign(
            c.me,
            &Answer {
                names: self.link.names.clone(),
                n: ask.n,
                want: ask.want,
                given,
            },
        );
        let first = json!({ "n": ask.n, "chunks": chunks.len(), "record": record });
        let rest = chunks
            .iter()
            .enumerate()
            .map(|(place, data)| ("chunk", json!({ "n": ask.n, "place": place, "data": data })));
        let left = std::iter::once(("answer", first)).chain(rest).collect();
        Some(Sending { left })
    }

    /// One project's hand-over as this Mac holds it now, once the room's relay has told it of
    /// every revocation it has.
    fn hand_over(&self, c: &mut Ctx, to: &Compared, e: &Entry) -> Result<String, Without> {
        let relay = match c.rooms.load(&e.room) {
            Ok(Some(held)) => held.relay,
            Ok(None) => return Err(Without::Host),
            Err(_) => return Err(Without::Unchecked),
        };
        let rows = c.wire.chain(&relay, &e.room).map_err(|why| match why {
            NoChain::NotMember => Without::NotMember,
            NoChain::Later => Without::Unchecked,
        })?;
        let held = match c.rooms.heard(&e.room, &rows, &to.new.id()) {
            Ok(Some(held)) => held,
            Ok(None) => return Err(Without::Host),
            Err(_) => return Err(Without::Unchecked),
        };
        let room = Room {
            view: &held.view,
            keys: &held.keys,
            chain: &held.chain,
            waiting: &held.waiting,
            hosted: false,
        };
        match HandOver::make(c.me, to, room, &self.name, c.now) {
            Ok(h) => Ok(B64.encode(serde_json::to_vec(&h).expect("a hand-over serializes"))),
            Err(LinkRefusal::Revoked) => Err(Without::Removed),
            Err(_) => Err(Without::Host),
        }
    }
}
