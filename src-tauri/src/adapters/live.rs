//! A [`Session`] joined to a running agent's pipes.

use super::{Event, Session};
use std::io::{self, BufRead, Write};
use std::sync::{mpsc, Mutex};
use std::time::Duration;

/// How long an agent gets to confirm a lower.
pub const LOWER_WAIT: Duration = Duration::from_secs(5);

pub struct Live<W> {
    /// Held while writing, so lines reach the agent in the order the session made them. An agent
    /// that stops reading can block a write; ending its process frees it.
    inner: Mutex<(Session, W)>,
    /// Told how the lower under way ended, by [`Live::pump`].
    lowering: Mutex<Option<mpsc::Sender<bool>>>,
}

impl<W: Write> Live<W> {
    /// Open the conversation on the agent's stdin.
    pub fn open(mut session: Session, mut stdin: W) -> io::Result<Live<W>> {
        let lines = session.open();
        write(&mut stdin, &lines)?;
        Ok(Live {
            inner: Mutex::new((session, stdin)),
            lowering: Mutex::default(),
        })
    }

    pub fn send(&self, text: &str) -> io::Result<()> {
        self.with(true, |s| s.send(text))
    }

    /// Bring the running agent down to `to` now, while [`Live::pump`] reads it: true once the agent
    /// says it is done, since a pipe takes a line nobody reads; false when its runtime can't lower it
    /// in place, or refused. Fails when it hasn't said within [`LOWER_WAIT`] of the line going.
    pub fn lower(&self, to: super::Access) -> io::Result<bool> {
        let (tx, done) = mpsc::channel();
        *self.lowering() = Some(tx.clone());
        self.with(false, move |s| {
            s.lower(to).unwrap_or_else(|| {
                let _ = tx.send(false);
                Vec::new()
            })
        })?;
        done.recv_timeout(LOWER_WAIT).map_err(io::Error::other)
    }

    fn lowering(&self) -> std::sync::MutexGuard<'_, Option<mpsc::Sender<bool>>> {
        self.lowering.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Answer the tool call [`super::Event::Call`] `id`. A call may be answered from another
    /// thread while [`Live::pump`] reads on.
    pub fn answer(&self, id: &str, reply: Result<String, String>) -> io::Result<()> {
        self.with(false, |s| s.answer(id, reply))
    }

    pub fn interrupt(&self) -> io::Result<()> {
        // Nothing to end in an agent that can take nothing.
        self.with(false, Session::interrupt)
    }

    /// Read the agent's stdout until it ends, answering it and handing on each event.
    pub fn pump(&self, mut stdout: impl BufRead, mut on: impl FnMut(Event)) -> io::Result<()> {
        let mut line = Vec::new();
        while stdout.read_until(b'\n', &mut line)? > 0 {
            let mut events = Vec::new();
            let text = String::from_utf8_lossy(&line);
            let wrote = self.with(false, |s| {
                let step = s.read(&text);
                events = step.events;
                step.write
            });
            for event in events {
                if matches!(event, Event::Lowered | Event::Broken(_)) {
                    let lowering = self.lowering().take();
                    lowering.map(|l| l.send(event == Event::Lowered));
                }
                on(event);
            }
            wrote?;
            line.clear();
        }
        // It says no more, so a lower under way isn't waited for.
        self.lowering().take();
        Ok(())
    }

    /// A line that didn't go leaves the session waiting on a turn the agent never got, so it
    /// breaks off. `taking` asks for a message to go, which fails while the agent can take none.
    fn with(&self, taking: bool, f: impl FnOnce(&mut Session) -> Vec<String>) -> io::Result<()> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let (session, stdin) = &mut *inner;
        let lines = f(session);
        let wrote = write(stdin, &lines);
        if wrote.is_err() {
            session.break_off();
        }
        if taking && session.broken() {
            return wrote.and(Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "the agent can take no more messages",
            )));
        }
        wrote
    }
}

fn write(stdin: &mut impl Write, lines: &[String]) -> io::Result<()> {
    for line in lines {
        stdin.write_all(format!("{line}\n").as_bytes())?;
    }
    stdin.flush()
}
