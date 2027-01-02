//! The name an agent's answer gives its thread (`nameFromAnswers` in src/threadLogic.ts), as the
//! room gets it. An answer sums up its whole thread, which can hold words its readers were never
//! sent, and only the host's Mac has them all. So the name is taken off such an answer here, and
//! any other is marked as checked: a reader's window lets only a checked name replace an earlier one.

use crate::channels::{private_at, View, Written};
use crate::chat::{about_message, host_only, line_break, private_ids, quote_of, Event};
use std::collections::{BTreeMap, BTreeSet, HashSet};

/// How the line starts, and how the mark does.
const NAME: &str = "<!-- yoke:thread-name";
/// Added to an answer whose name everyone it goes to may read.
pub(crate) const CHECKED: &str = "<!-- yoke:thread-name-checked -->";

/// The project's thread, as `named` reads it.
pub(crate) struct AnswerNames<'a> {
    events: &'a [Event],
    view: &'a View,
    written: &'a Written,
    /// Where the lines the room is sent begin.
    since: usize,
    private: HashSet<&'a str>,
    /// What each message hangs from, or is another delivery of.
    above: BTreeMap<&'a str, &'a str>,
}

impl<'a> AnswerNames<'a> {
    /// `written` has been `through` `events`.
    pub(crate) fn new(
        events: &'a [Event],
        view: &'a View,
        written: &'a Written,
        since: usize,
    ) -> Self {
        AnswerNames {
            events,
            view,
            written,
            since,
            private: private_ids(events),
            above: BTreeMap::new(),
        }
    }

    /// Line `at` of the thread as the room gets it.
    pub(crate) fn named(&mut self, at: usize) -> Event {
        let mut e = self.events[at].clone();
        let readable = match &e {
            Event::Reply { text, .. } if text.contains(NAME) => self.all_readable(at),
            _ => return e,
        };
        if let Event::Reply { text, .. } = &mut e {
            if readable {
                *text = format!("{}\n{CHECKED}", text.replace(CHECKED, "").trim_end());
            } else {
                *text = without_name(text);
            }
        }
        e
    }

    /// Whether line `at` is an answer that names its thread, with a name not everyone may read: it, or
    /// what came before it in the thread, was for chosen people only.
    pub(crate) fn kept(&mut self, at: usize) -> bool {
        let e = &self.events[at];
        matches!(e, Event::Reply { text, .. } if text.contains(NAME))
            && (private_at(self.view, self.written, at, e).is_some() || !self.all_readable(at))
    }

    /// Whether everyone answer `at` goes to was sent all that came before it in its thread.
    fn all_readable(&mut self, at: usize) -> bool {
        if self.above.is_empty() {
            self.link();
        }
        let spell = |at: usize| private_at(self.view, self.written, at, &self.events[at]);
        let answer = spell(at);
        let root = self.root(id_of(&self.events[at]));
        let before = self.events[..at].iter().enumerate();
        let mut there = before.filter(|(_, e)| self.root(id_of(e)) == root);
        there.all(|(i, e)| {
            if i < self.since || host_only(e, &self.private) {
                return false;
            }
            match (spell(i), &answer) {
                (None, _) => true,
                (Some(_), None) => false,
                // Of one time, as someone added later is handed that time's keys alone.
                (Some(line), Some(answer)) => {
                    line.channel.id == answer.channel.id
                        && line.nth == answer.nth
                        && answer.readers().is_subset(&line.readers())
                }
            }
        })
    }

    /// Join each message to what it answers, and to the other deliveries of it. A thread here can
    /// only be wider than the one the window draws.
    fn link(&mut self) {
        let mut quoted: Vec<(&'a str, String)> = Vec::new();
        for e in self.events {
            match e {
                Event::Sent {
                    id,
                    context,
                    group_id,
                    ..
                } => {
                    if let Some(group) = group_id {
                        self.join(id, group);
                    }
                    if let Some(quote) = context.as_deref().and_then(quote_of) {
                        quoted.push((id, quote.id));
                    }
                }
                Event::Posted { id, answers, .. } => {
                    for to in answers.as_deref().into_iter().chain(about_message(e)) {
                        self.join(id, to);
                    }
                }
                _ => {}
            }
        }
        let ids: BTreeMap<&str, &'a str> =
            (self.events.iter()).map(|e| (id_of(e), id_of(e))).collect();
        for (id, to) in quoted {
            if let Some(to) = ids.get(to.as_str()) {
                self.join(id, to);
            }
        }
    }

    fn join(&mut self, id: &'a str, to: &'a str) {
        let (id, to) = (self.root(id), self.root(to));
        self.above.insert(id, to);
    }

    fn root(&self, mut id: &'a str) -> &'a str {
        while let Some(above) = self.above.get(id).filter(|above| **above != id) {
            id = above;
        }
        id
    }
}

/// Whether everyone in the project may read every line of the thread message `message` is in:
/// none of it was written in private, nor in an added channel that `unsure` names. False when
/// there is no such message. `written` has been `through` `events`.
pub(crate) fn all_open(
    events: &[Event],
    view: &View,
    written: &Written,
    message: &str,
    unsure: impl Fn(&str) -> bool,
) -> bool {
    let mut thread = AnswerNames::new(events, view, written, 0);
    thread.link();
    let root = thread.root(message).to_string();
    let mut lines = (events.iter().enumerate())
        .filter(|(_, e)| thread.root(id_of(e)) == root)
        .peekable();
    let mut channels = BTreeSet::new();
    lines.peek().is_some()
        && lines.all(|(at, e)| {
            channels.extend(view.placed.get(id_of(e)));
            private_at(view, written, at, e).is_none()
        })
        && !channels.into_iter().any(|id| unsure(id))
}

/// The message a line is, or is about.
fn id_of(e: &Event) -> &str {
    match e {
        Event::Posted { id, .. } => id,
        _ => crate::channels::message_of(e).unwrap_or_default(),
    }
}

/// `text` without any name, whatever follows it on its line kept.
fn without_name(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find(NAME) {
        out.push_str(&rest[..start]);
        let mark = &rest[start..];
        let line = mark.find(line_break).unwrap_or(mark.len());
        // A name can hold `-->` itself; one left open on its line hides what follows to the next.
        let end = (mark[..line].rfind("-->"))
            .or_else(|| mark.find("-->"))
            .map_or(line, |at| at + "-->".len());
        rest = &mark[end..];
    }
    (out + rest).trim_end().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_goes_whole_and_the_words_around_it_stay() {
        for (text, left) in [
            ("Done.\n\n<!-- yoke:thread-name zqxv plan -->", "Done."),
            ("Done.\r\n<!-- yoke:thread-name zqxv --> b -->\r\nBye.", "Done.\r\n\r\nBye."),
            ("a <!-- yoke:thread-name zqxv --> b", "a  b"),
            ("a\n<!-- yoke:thread-name zqxv\nzqxv -->\nb", "a\n\nb"),
            ("a\n<!-- yoke:thread-name zqxv", "a"),
            (
                "<!-- yoke:thread-name zqxv -->\nb\n<!-- yoke:thread-name zqxv -->\n<!-- yoke:thread-name-checked -->",
                "\nb",
            ),
        ] {
            assert_eq!(without_name(text), left, "{text:?}");
        }
    }
}
