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
}

impl Session {
    pub fn new(protocol: Box<dyn Protocol>) -> Session {
        Session {
            protocol,
            ready: false,
            turn: Turn::None,
            interrupt: false,
            waiting: VecDeque::new(),
        }
    }

    pub fn open(&mut self) -> Vec<String> {
        self.protocol.open()
    }

    /// Give it a message: now when it is free, otherwise after the messages before it.
    pub fn send(&mut self, text: &str) -> Vec<String> {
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
                _ => {}
            }
        }
        step.write.extend(self.next());
        step
    }

    fn next(&mut self) -> Vec<String> {
        if !self.ready || self.turn != Turn::None {
            return Vec::new();
        }
        let Some(text) = self.waiting.pop_front() else {
            return Vec::new();
        };
        self.turn = Turn::Sent;
        self.protocol.turn(&text)
    }
}
