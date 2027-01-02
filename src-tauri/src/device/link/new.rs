//! The new Mac's side of the hand-over transfer (K3, §12): it reads the list, asks for one project
//! at a time, and keeps each only once the whole signed hand-over checks out. Chunks stay in memory.

use super::rooms::{plain, NotKept};
use super::transfer::*;
use super::HandOver;
use crate::device::code::Shown;
use crate::device::B64;
use base64::Engine;
use serde_json::json;

/// How long after the signed answer or the last chunk a try fails.
const CHUNK_WAIT_MS: u64 = 30_000;
/// How long until a failed one is asked for again.
const AGAIN_MS: u64 = 10_000;
const TRIES: u32 = 3;
/// A gap between ticks this long is this Mac asleep or stopped, not a slow answer.
const AWAY_MS: u64 = 10_000;

/// The list the signed Open announced.
struct List {
    /// When this Mac first read the Open.
    at: u64,
    /// Each project, or none until its page is read.
    entries: Vec<Option<Entry>>,
    states: Vec<State>,
    /// The pages still to read.
    unread: Vec<usize>,
    /// Pages 3 tries failed for.
    failed: Vec<usize>,
}

struct Asked {
    n: u64,
    want: Want,
    record: String,
    sent: bool,
    at: u64,
    /// The signed answer's length, chunks and SHA-256.
    content: Option<(usize, usize, String)>,
    chunks: Vec<String>,
    /// When the answer or the last chunk came.
    heard: u64,
}

pub struct NewMac {
    link: Link,
    list: Option<List>,
    n: u64,
    asked: Option<Asked>,
    /// The states the relay last took from this Mac.
    told: String,
    /// What failed last, and how many times in a row.
    tries: (Want, u32),
    rest_until: u64,
    ticked: u64,
}

impl NewMac {
    /// From the moment this Mac shows the code.
    pub fn new(shown: Shown, now: u64) -> NewMac {
        NewMac {
            link: Link::new(Side::New, shown, now),
            list: None,
            n: 0,
            asked: None,
            told: String::new(),
            tries: (Want::Nothing, 0),
            rest_until: 0,
            ticked: now,
        }
    }

    /// The person pressed Confirm. False when it came too late or can't be taken.
    pub fn confirm(&mut self, c: &mut Ctx) -> bool {
        if !self.link.same_account(c) {
            self.stop(c, Over::Cancelled);
            return false;
        }
        self.link.confirm(c)
    }

    /// The person said the codes don't match.
    pub fn mismatch(&mut self, c: &mut Ctx) {
        self.end(c, Over::Mismatch);
    }

    /// Cancel, quitting and sign-out. Tick on until [`NewMac::done`], or once when quitting.
    pub fn cancel(&mut self, c: &mut Ctx) {
        self.end(c, Over::Cancelled);
    }

    /// Try again beside a project that didn't finish.
    pub fn try_again(&mut self, project: usize) {
        if let Some(s) = self.list.as_mut().and_then(|l| l.states.get_mut(project)) {
            if matches!(s, State::Failed | State::Unsaved) {
                *s = State::Waiting;
                if self.tries.0 == Want::Project(project) {
                    self.tries.1 = 0;
                }
            }
        }
    }

    /// Try again beside "Couldn't get the whole list".
    pub fn try_list_again(&mut self) {
        if let Some(l) = &mut self.list {
            l.unread.append(&mut l.failed);
        }
    }

    pub fn done(&self) -> bool {
        self.link.done()
    }

    pub fn view(&self, now: u64) -> View {
        let over = self.link.over().cloned();
        let rows = self.list.iter().flat_map(|l| {
            l.entries
                .iter()
                .zip(&l.states)
                .enumerate()
                .map(|(i, (e, s))| Row {
                    room: e.as_ref().map(|e| e.room.clone()),
                    state: *s,
                    chunks: (self.asked.as_ref())
                        .filter(|a| a.want == Want::Project(i))
                        .and_then(|a| Some((a.chunks.len(), a.content.as_ref()?.1))),
                })
        });
        let rows: Vec<Row> = rows.collect();
        let quiet = match &self.asked {
            Some(a) => a.content.is_none() && now.saturating_sub(a.at) >= QUIET_MS,
            None => self.list.is_none(),
        };
        View {
            copied: rows.iter().filter(|r| r.state == State::Copied).count(),
            rows,
            no_list: self.list.is_none(),
            met: self.list.is_some(),
            list_failed: self
                .list
                .as_ref()
                .is_some_and(|l| !l.failed.is_empty() || (over.is_some() && !l.unread.is_empty())),
            waiting: over.is_none() && self.link.confirmed().is_some() && quiet,
            over,
        }
    }

    fn marks(&self) -> String {
        let states = self.list.iter().flat_map(|l| &l.states);
        states.map(|s| s.mark()).collect()
    }

    /// Drops what was in flight, so it shows as waiting rather than copying.
    fn put_back(&mut self) {
        self.asked = None;
        for s in self.list.iter_mut().flat_map(|l| &mut l.states) {
            if *s == State::Copying {
                *s = State::Waiting;
            }
        }
    }

    fn end(&mut self, c: &mut Ctx, over: Over) {
        self.put_back();
        let states = self.list.is_some().then(|| self.marks());
        self.link.end(c, over, states);
    }

    fn stop(&mut self, c: &mut Ctx, over: Over) {
        self.put_back();
        self.link.stop(c, over);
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
        let away = c.now.saturating_sub(self.ticked) > AWAY_MS;
        self.ticked = c.now;
        if let Some(a) = self.asked.as_mut().filter(|_| away) {
            a.heard = c.now;
        }
        if (self.list.as_ref()).is_some_and(|l| c.now >= l.at.saturating_add(TRANSFER_MS)) {
            self.stop(c, Over::Expired);
            return false;
        }
        let (after, place) = match &self.asked {
            Some(a) => (a.n - 1, a.chunks.len()),
            None => (self.n, 0),
        };
        let Ok(held) = c.wire.read(&self.link.names.transfer, after, place) else {
            return false;
        };
        if self.link.other_end(&held).is_some() {
            self.stop(c, Over::ByOther);
            return false;
        }
        if self.list.is_none() {
            self.list = self.opened(&held, c.now);
        } else if held.open.is_none() {
            self.stop(c, Over::Expired);
            return false;
        }
        let Some((_, at)) = self.link.confirmed() else {
            return false;
        };
        if self.list.is_none() {
            if c.now >= at.saturating_add(OPEN_WAIT_MS) {
                self.end(c, Over::NoOpen);
                return true;
            }
            return false;
        }
        match self.asked.take() {
            Some(asked) => self.fetch(c, asked, held),
            None => self.next(c),
        }
    }

    /// The list a signed Open announces, with nothing of it read yet.
    fn opened(&self, held: &Held, now: u64) -> Option<List> {
        let names = &self.link.names;
        let open: Open = read(held.open.as_ref()?, &names.old, names)?;
        if open.projects > PROJECTS_MAX || open.pages != open.projects.div_ceil(PAGE) {
            return None;
        }
        Some(List {
            at: now,
            entries: vec![None; open.projects],
            states: vec![State::Unlisted; open.projects],
            unread: (0..open.pages).collect(),
            failed: Vec::new(),
        })
    }

    /// Asks for what is next, says how things stand when nothing is, or finishes.
    fn next(&mut self, c: &mut Ctx) -> bool {
        if c.now < self.rest_until {
            return false;
        }
        let marks = self.marks();
        let Some(l) = &mut self.list else {
            return false;
        };
        let waiting = l.states.iter().position(|s| *s == State::Waiting);
        let want = match (l.unread.iter().min(), waiting) {
            (Some(p), _) => Want::Page(*p),
            (None, Some(i)) => {
                l.states[i] = State::Copying;
                Want::Project(i)
            }
            (None, None) if l.failed.is_empty() && l.states.iter().all(|s| s.settled()) => {
                self.end(c, Over::Finished);
                return true;
            }
            (None, None) if self.told == marks => return false,
            (None, None) => Want::Nothing,
        };
        self.n += 1;
        let ask = Ask {
            names: self.link.names.clone(),
            n: self.n,
            states: self.marks(),
            want,
        };
        self.asked = Some(Asked {
            n: self.n,
            want,
            record: sign(c.me, &ask),
            sent: false,
            at: c.now,
            content: None,
            chunks: Vec::new(),
            heard: c.now,
        });
        self.send(c)
    }

    fn send(&mut self, c: &mut Ctx) -> bool {
        let Some(a) = &mut self.asked else {
            return false;
        };
        let body = json!({ "n": a.n, "record": a.record });
        match c.wire.write(&self.link.names.transfer, "ask", body) {
            Ok(()) => {
                a.sent = true;
                let nothing = a.want == Want::Nothing;
                self.told = self.marks();
                if nothing {
                    self.asked = None;
                }
                true
            }
            // The relay has a higher number than this Mac gave: ask again with the next.
            Err(Fail::Stale) => {
                self.put_back();
                false
            }
            // An ended or missing transfer is for the next read to tell, with who ended it.
            Err(_) => false,
        }
    }

    /// Goes on with the ask in flight.
    fn fetch(&mut self, c: &mut Ctx, mut a: Asked, held: Held) -> bool {
        if !a.sent {
            self.asked = Some(a);
            return self.send(c);
        }
        if a.content.is_none() {
            let names = &self.link.names;
            let answer = held.answer.as_ref();
            let answer = answer.and_then(|f| read::<Answer>(&f.record, &names.old, names));
            match answer
                .filter(|r| r.n == a.n && r.want == a.want)
                .map(|r| r.given)
            {
                None => {
                    self.asked = Some(a);
                    return false;
                }
                Some(Given::Without(why)) => {
                    self.without(c, a.want, why);
                    return true;
                }
                Some(Given::Content {
                    length,
                    chunks,
                    sha256,
                }) => {
                    if !(1..=CHUNKS_MAX).contains(&chunks) || length > chunks * CHUNK_MAX {
                        self.failed(c, a.want);
                        return true;
                    }
                    a.content = Some((length, chunks, sha256));
                    a.heard = c.now;
                }
            }
        }
        let Some((length, chunks, digest)) = a.content.clone() else {
            return false;
        };
        let Some(chunk) = held.chunk else {
            if c.now >= a.heard.saturating_add(CHUNK_WAIT_MS) {
                self.failed(c, a.want);
            } else {
                self.asked = Some(a);
            }
            return false;
        };
        a.chunks.push(chunk);
        a.heard = c.now;
        if a.chunks.len() < chunks {
            self.asked = Some(a);
            return true;
        }
        let text = a.chunks.concat();
        if text.len() != length || sha256(&text) != digest {
            self.failed(c, a.want);
            return true;
        }
        match a.want {
            Want::Page(p) => self.page(c, p, &text),
            Want::Project(i) => self.project(c, i, &text),
            Want::Nothing => {}
        }
        true
    }

    fn without(&mut self, c: &mut Ctx, want: Want, why: Without) {
        let state = match why {
            Without::Unchecked => return self.failed(c, want),
            Without::Host => State::AskHost,
            Without::Removed => State::Removed,
            Without::NotMember => State::NotMember,
        };
        match want {
            Want::Project(i) => self.set(i, state),
            _ => self.failed(c, want),
        }
    }

    fn set(&mut self, project: usize, state: State) {
        if let Some(l) = &mut self.list {
            l.states[project] = state;
        }
    }

    /// A try that failed: the same again after a rest, or on to the rest of the list.
    fn failed(&mut self, c: &mut Ctx, want: Want) {
        if self.tries.0 != want {
            self.tries = (want, 0);
        }
        self.tries.1 += 1;
        let last = self.tries.1 >= TRIES;
        if last {
            self.tries.1 = 0;
        } else {
            self.rest_until = c.now + AGAIN_MS;
        }
        match want {
            Want::Project(i) if last => self.set(i, State::Failed),
            Want::Project(i) => self.set(i, State::Waiting),
            Want::Page(p) if last => {
                if let Some(l) = &mut self.list {
                    l.unread.retain(|u| *u != p);
                    l.failed.push(p);
                }
            }
            _ => {}
        }
    }

    fn page(&mut self, c: &mut Ctx, p: usize, text: &str) {
        let bytes = B64.decode(text).unwrap_or_default();
        let entries: Vec<Entry> = serde_json::from_slice(&bytes).unwrap_or_default();
        let Some(l) = &mut self.list else {
            return;
        };
        let from = p * PAGE;
        if entries.len() != PAGE.min(l.entries.len() - from) {
            return self.failed(c, Want::Page(p));
        }
        for (i, e) in entries.into_iter().enumerate() {
            let held = c.rooms.load(&e.room);
            l.states[from + i] = if !crate::relay::trusted(&e.relay, &c.wire.base()) {
                State::OtherServer
            } else if !plain(&e.room) {
                State::AskHost
            } else if matches!(held, Ok(Some(h)) if !h.keys.waiting()) {
                State::Held
            } else {
                State::Waiting
            };
            l.entries[from + i] = Some(e);
        }
        l.unread.retain(|u| *u != p);
    }

    /// Keeps a project whose content matched the signed answer, if the hand-over checks out.
    fn project(&mut self, c: &mut Ctx, i: usize, text: &str) {
        let entry = self.list.as_ref().and_then(|l| l.entries[i].clone());
        let (Some(entry), Some((compared, _))) = (entry, self.link.confirmed()) else {
            return;
        };
        let bytes = B64.decode(text).unwrap_or_default();
        let opened = (serde_json::from_slice::<HandOver>(&bytes).ok())
            .filter(|h| h.body.room == entry.room)
            .and_then(|h| h.open(c.me, compared).ok());
        let (old, me) = (compared.other.id(), c.me.id());
        let state = match opened.map(|o| c.rooms.keep(&entry.relay, o, &old, &me)) {
            Some(Ok(())) => State::Copied,
            Some(Err(NotKept::Disk)) => State::Unsaved,
            Some(Err(NotKept::Differs)) | None => State::AskHost,
        };
        self.set(i, state);
        if state == State::Copied {
            post_addition(c.wire, c.rooms, &entry.room);
        }
    }
}
