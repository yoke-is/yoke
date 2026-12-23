//! When to say what to an agent, the same for every vendor: one turn at a time, later messages
//! in order behind it, and an interrupt that is never too early.

use super::{Event, Protocol, Step};
use std::collections::VecDeque;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Turn {
    None,
    /// Sent; the vendor hasn't said it started.
    Sent,
    Started,
}

pub struct Session {
    protocol: Box<dyn Protocol>,
    ready: bool,
    turn: Turn,
    /// An interrupt asked for before the turn started: Codex refuses one that early.
    interrupt: bool,
    waiting: VecDeque<String>,
    /// The agent can take no more: it said so, or a line to it didn't go.
    broken: bool,
}

impl Session {
    pub fn new(protocol: Box<dyn Protocol>) -> Session {
        Session {
            protocol,
            ready: false,
            turn: Turn::None,
            interrupt: false,
            waiting: VecDeque::new(),
            broken: false,
        }
    }

    pub fn open(&mut self) -> Vec<String> {
        self.protocol.open()
    }

    /// Give it a message: now when it is free, otherwise after the messages before it.
    pub fn send(&mut self, text: &str) -> Vec<String> {
        if self.broken {
            return Vec::new();
        }
        self.waiting.push_back(text.into());
        self.next()
    }

    /// End the turn that runs now, or the one about to. Messages behind it still go.
    pub fn interrupt(&mut self) -> Vec<String> {
        if self.turn == Turn::Started {
            return self.protocol.interrupt();
        }
        self.interrupt = self.turn == Turn::Sent || !self.waiting.is_empty();
        Vec::new()
    }

    /// The lines that bring it down to `to` now, or None when it can't be lowered in place: its
    /// runtime can't, or it takes no more lines, so the caller stops it.
    pub fn lower(&mut self, to: super::Access) -> Option<Vec<String>> {
        if self.broken {
            return None;
        }
        self.protocol.lower(to)
    }

    /// The answer to tool call `id`.
    pub fn answer(&mut self, id: &str, reply: Result<String, String>) -> Vec<String> {
        if self.broken {
            return Vec::new();
        }
        self.protocol.answer(id, reply)
    }

    /// Whether the agent can take no more, so a message to it goes nowhere.
    pub fn broken(&self) -> bool {
        self.broken
    }

    /// Nothing more goes to the agent, and nothing waits for it.
    pub fn break_off(&mut self) {
        self.broken = true;
        self.turn = Turn::None;
        self.waiting.clear();
    }

    pub fn read(&mut self, line: &str) -> Step {
        let mut step = self.protocol.read(line);
        for event in &step.events {
            match event {
                Event::Ready => self.ready = true,
                Event::TurnStarted => {
                    self.turn = Turn::Started;
                    if std::mem::take(&mut self.interrupt) {
                        step.write.extend(self.protocol.interrupt());
                    }
                }
                Event::TurnEnded { .. } => {
                    self.turn = Turn::None;
                    self.interrupt = false;
                }
                Event::Broken(_) => self.break_off(),
                _ => {}
            }
        }
        step.write.extend(self.next());
        step
    }

    fn next(&mut self) -> Vec<String> {
        if self.broken || !self.ready || self.turn != Turn::None {
            return Vec::new();
        }
        let Some(text) = self.waiting.pop_front() else {
            return Vec::new();
        };
        self.turn = Turn::Sent;
        self.protocol.turn(&text)
    }
}
