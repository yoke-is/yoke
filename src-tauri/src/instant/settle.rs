//! Who gets a person's message, settled before a model sees a word of it. The checks on whether
//! that agent may have it come after, in [`super::scope::authorize`].

use std::collections::{HashMap, VecDeque};
use std::io;
use std::sync::OnceLock;

use regex::Regex;

use super::record::{reply_file, Target};
use super::scope::{Writer, LEAD};
use crate::channels::{Channel, View};
use crate::chat::{quote_of, Author, Event, Role, Threads};

/// Whom the person addressed, by an @mention or as the composer's recipient. A name in plain
/// words doesn't count.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Addressed<'a> {
    /// No one, or the lead: people see one concierge, and the front line speaks as it.
    Concierge,
    Agent(&'a Target),
    /// Several agents, or a Send to agents from a canvas.
    Several,
}

pub struct Incoming<'a> {
    pub text: &'a str,
    /// What the person had quoted or selected.
    pub context: Option<&'a str>,
    pub author: &'a Writer,
    /// What the project calls its lead, which people often write first.
    pub concierge: &'a str,
    pub channel: &'a Channel,
    pub addressed: Addressed<'a>,
    /// An agent has a question open to them here ([`Questions::open_to`]), or that can't be told.
    pub asked: bool,
}

/// Why Yoke chose, for the model and the tests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Because {
    Named,
    Attached,
    Asked,
    Approval,
    Invited,
    /// Nothing decides it, so the model does.
    Open,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Settled {
    /// The front line leaves it alone: it goes to its agents as it does without one.
    Today,
    To {
        target: Target,
        /// The model doesn't choose: whatever it says, `target` gets the message.
        settled: bool,
        because: Because,
    },
}

/// The first rule that fits decides.
pub fn settle(m: &Incoming, lead: &Target) -> Settled {
    let private = m.text.starts_with(crate::chat::IMESSAGE_MARK)
        || m.text.starts_with(crate::chat::IMESSAGE_QUOTED);
    if private || m.addressed == Addressed::Several || m.channel.refusal(None).is_some() {
        return Settled::Today;
    }
    let to_lead = |because, settled| Settled::To {
        target: lead.clone(),
        settled,
        because,
    };
    match m.addressed {
        Addressed::Agent(agent) if agent.name != LEAD => Settled::To {
            target: agent.clone(),
            settled: true,
            because: Because::Named,
        },
        _ if has_link(m.text) || attached(m.text) || m.context.is_some_and(quotes_attached) => {
            to_lead(Because::Attached, true)
        }
        _ if m.asked => to_lead(Because::Asked, true),
        _ if approves_or_refuses(m.text, m.concierge) => to_lead(Because::Approval, true),
        // `Record::line` holds them to an answer or the lead.
        _ if matches!(m.author, Writer::Guest { .. }) => to_lead(Because::Invited, false),
        _ => to_lead(Because::Open, false),
    }
}

/// A picture, a file or a list of them, as the composer and the room write them into a message.
fn attached(text: &str) -> bool {
    (text.lines().map(str::trim)).any(|l| l == "Attached:" || l == "[Image attached]")
        || text.contains("![")
        || text.contains("data:image/")
}

/// The same in what a message quotes. A quoted picture is an `[Image: …]` line of its words, or the
/// number of the one picture replied to.
fn quotes_attached(context: &str) -> bool {
    attached(context)
        || context.contains("[Image: ")
        || quote_of(context).is_some_and(|q| q.image.is_some() || attached(&q.text))
}

/// Something to open: an address, or a capture named by its id.
fn has_link(text: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(concat!(
            r"(?i)\b(?:[a-z][a-z0-9+.-]*://|www\.|mailto:)\S",
            r"|\b(?:[a-z0-9-]+\.)+[a-z]{2,}/\S",
            r"|\bchief capture\b|\bcapture-[0-9a-z]{8,}",
        ))
        .expect("valid")
    });
    re.is_match(text)
}

/// Whether `text` only approves, refuses or picks an option, or starts by doing so. It reads
/// words, not meaning: one it wrongly takes for an approval costs the lead a ticket, and the
/// rest of them are the model's to hand on.
fn approves_or_refuses(text: &str, concierge: &str) -> bool {
    const SAYS_SO: [&str; 49] = [
        "yes",
        "mm",
        "hmm",
        "mhm",
        "uh",
        "huh",
        "yep",
        "yeah",
        "yea",
        "yup",
        "ya",
        "y",
        "sure",
        "absolutely",
        "definitely",
        "agreed",
        "agree",
        "correct",
        "confirmed",
        "confirm",
        "approve",
        "approved",
        "approving",
        "lgtm",
        "proceed",
        "go",
        "ship",
        "merge",
        "do",
        "no",
        "nope",
        "nah",
        "n",
        "dont",
        "never",
        "stop",
        "cancel",
        "deny",
        "denied",
        "reject",
        "rejected",
        "decline",
        "declined",
        "skip",
        "perfect",
        "👍",
        "👎",
        "✅",
        "❌",
    ];
    const FILLER: [&str; 24] = [
        "ok", "okay", "k", "please", "pls", "thanks", "thank", "you", "it", "that", "this", "them",
        "all", "both", "ahead", "for", "with", "now", "then", "sounds", "good", "great", "fine",
        "not",
    ];
    /// Said first, these answer something whatever follows.
    const STARTS: [&str; 12] = [
        "yes",
        "yep",
        "yeah",
        "yup",
        "approve",
        "approved",
        "approving",
        "nope",
        "lgtm",
        "agreed",
        "confirmed",
        "👍",
    ];
    const STARTS_WITH: [[&str; 2]; 6] = [
        ["go", "ahead"],
        ["go", "for"],
        ["do", "it"],
        ["ship", "it"],
        ["merge", "it"],
        ["go", "with"],
    ];
    let lower = text.to_lowercase().replace(['\'', '’'], "");
    let lower = lower.trim_start_matches(|c: char| c == '@' || c.is_whitespace());
    // A name that begins another word isn't the name: "Dragonfly".
    let lower = (lower.strip_prefix(&concierge.to_lowercase()))
        .filter(|rest| !concierge.is_empty() && !rest.starts_with(char::is_alphanumeric))
        .unwrap_or(lower)
        .trim_start_matches(|c: char| !c.is_alphanumeric() && !"👍👎✅❌".contains(c));
    let words: Vec<&str> = lower
        // A thumb's skin tone and an emoji's variation mark are no part of the word.
        .split(|c: char| !(c.is_alphanumeric() || matches!(c, '👍' | '👎' | '✅' | '❌')))
        .filter(|w| !w.is_empty())
        .collect();
    let Some(first) = words.first() else {
        return false;
    };
    let says_so = |w: &&str| SAYS_SO.contains(w);
    let bare = words.len() <= 6
        && words.iter().all(|w| says_so(w) || FILLER.contains(w))
        && (words.iter().any(says_so)
            // "OK" and "sounds good" agree to something; "OK thanks" and "great" don't.
            || !words.iter().any(|w| w.starts_with("thank"))
                && words.iter().any(|w| matches!(*w, "ok" | "okay" | "k" | "fine" | "sounds")));
    // "A", "2b", "option 3": the key of a choice someone offered.
    let key = |w: &str| w.chars().count() <= 2 && w.chars().all(char::is_alphanumeric);
    let picks = match words.as_slice() {
        [one] => key(one) && !matches!(*one, "hi" | "yo"),
        ["option" | "choice", one] => key(one),
        _ => false,
    };
    // "No, leave it" answers something; "No rush" and "No idea" don't.
    let refuses = *first == "no" && lower.starts_with("no,");
    bare || picks
        || refuses
        || STARTS.contains(first)
        || STARTS_WITH.iter().any(|s| words.starts_with(s))
}

// ---- Questions an agent has open to a person

/// How long a question stays open when nothing answers it.
const OPEN_FOR: u64 = 24 * 60 * 60_000;
/// Messages whose thread is remembered. A quote of an older one counts as the channel's.
const REMEMBERED: usize = 5_000;

/// The person a question is to: a room member's id, or empty for the host.
type Person = String;

#[derive(Debug, Clone)]
struct Open {
    /// The message or post that asks, as `yoke:resolved` and a quote name it.
    id: String,
    at: u64,
}

#[derive(Debug, Clone)]
struct Known {
    /// The first message of the thread it is in.
    root: String,
    by: Person,
}

/// One project's open questions, read from its chat. An agent's question to a person stays open
/// until an agent's next final word to them there doesn't ask, someone marks it resolved, or a
/// day passes. "There" is the thread for a message in one, and the channel for one that isn't.
#[derive(Debug, Default)]
pub struct Questions {
    cursor: Option<u64>,
    messages: HashMap<String, Known>,
    order: VecDeque<String>,
    in_thread: HashMap<(String, Person), Open>,
    in_channel: HashMap<(String, Person), Open>,
}

impl Questions {
    /// Take in what the chat has said since the last read. The first read is of all of it, so
    /// make it before anyone waits. On an error, take every message as [`Incoming::asked`].
    pub fn read(&mut self, threads: &Threads, project: &str, view: &View) -> io::Result<()> {
        let (events, cursor, full) = threads.read_since(project, self.cursor)?;
        if full {
            *self = Questions::default();
        }
        for e in &events {
            self.take(view, e);
        }
        self.cursor = Some(cursor);
        Ok(())
    }

    fn take(&mut self, view: &View, e: &Event) {
        let channel = || crate::front_facts::channel_of(view, e);
        match e {
            Event::Sent {
                id,
                context,
                author,
                ..
            } => {
                let above = context.as_deref().and_then(quoted);
                self.know(id, above.as_deref(), person(author));
            }
            // The front line's own questions don't count.
            Event::Reply { id, file, .. } if *file == reply_file(id) => {}
            Event::Reply {
                id,
                at,
                is_final,
                text,
                ..
            } => {
                let known = self.messages.get(id).cloned().unwrap_or_else(|| Known {
                    root: id.clone(),
                    by: Person::default(),
                });
                self.agent_said(id, *at, *is_final, text, known, channel());
            }
            // Yoke's own notes are posts too, and no agent asks in them.
            Event::Posted {
                id,
                at,
                text,
                by_concierge: true,
                answers,
                ..
            } => {
                let above = answers.as_ref().and_then(|a| self.messages.get(a));
                let by = above.map(|k| k.by.clone()).unwrap_or_default();
                self.know(id, answers.as_deref(), by);
                let known = self.messages[id].clone();
                self.agent_said(id, *at, true, text, known, channel());
            }
            Event::Cancelled {
                id, deleted: true, ..
            } => self.close(id),
            _ => {}
        }
    }

    fn know(&mut self, id: &str, above: Option<&str>, by: Person) {
        let above = above.and_then(|a| self.messages.get(a));
        let root = above.map_or_else(|| id.to_string(), |k| k.root.clone());
        let new = Known { root, by };
        if self.messages.insert(id.into(), new).is_none() {
            self.order.push_back(id.into());
        }
        if self.order.len() > REMEMBERED {
            if let Some(old) = self.order.pop_front() {
                self.messages.remove(&old);
            }
        }
    }

    fn agent_said(
        &mut self,
        id: &str,
        at: u64,
        is_final: bool,
        text: &str,
        known: Known,
        channel: String,
    ) {
        for line in text.lines() {
            let done = (line.trim().strip_prefix("<!-- yoke:resolved msg-"))
                .and_then(|l| l.strip_suffix("-->"));
            if let Some(done) = done {
                self.close(done.trim());
            }
        }
        let (thread, channel) = ((known.root, known.by.clone()), (channel, known.by));
        if crate::presence::asks_a_question(text) {
            let open = Open { id: id.into(), at };
            self.in_thread.insert(thread, open.clone());
            self.in_channel.insert(channel, open);
        } else if is_final {
            self.in_thread.remove(&thread);
            self.in_channel.remove(&channel);
        }
    }

    fn close(&mut self, id: &str) {
        self.in_thread.retain(|_, q| q.id != id);
        self.in_channel.retain(|_, q| q.id != id);
    }

    /// Whether an agent has a question open to `author` where they write now: in the thread of
    /// the message that `context` quotes, else in `channel`.
    pub fn open_to(&self, author: &Writer, channel: &str, context: Option<&str>, now: u64) -> bool {
        let person = match author {
            Writer::Host => Person::default(),
            Writer::Guest { id, .. } => id.clone(),
        };
        let above = context.and_then(quoted);
        let open = match above.as_ref().and_then(|a| self.messages.get(a)) {
            Some(k) => self.in_thread.get(&(k.root.clone(), person)),
            None => self.in_channel.get(&(channel.into(), person)),
        };
        open.is_some_and(|q| now.saturating_sub(q.at) < OPEN_FOR)
    }
}

fn person(author: &Author) -> Person {
    match author.role {
        Role::Guest => author.id.clone(),
        _ => Person::default(),
    }
}

/// The id of the message that `context` quotes, by a reply or from a shared item's page.
fn quoted(context: &str) -> Option<String> {
    match context.trim().strip_prefix("Reply on the shared message ") {
        // A shared answer is named by its row, `id#0`, and a shared thread by its first message.
        Some(key) => {
            let id = key.split('#').next().unwrap_or_default().trim();
            Some(id.strip_prefix("thread-").unwrap_or(id).into())
        }
        None => quote_of(context).map(|q| q.id),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent(name: &str) -> Target {
        Target {
            name: name.into(),
            researcher: false,
            words: false,
        }
    }

    fn channel(agents: Option<&[&str]>) -> Channel {
        Channel {
            id: "general".into(),
            name: "General".into(),
            at: 0,
            agents: agents.map(|a| a.iter().map(|s| s.to_string()).collect()),
            people: None,
            joined: None,
        }
    }

    fn sam() -> Writer {
        Writer::Guest {
            id: "m7".into(),
            name: "Sam".into(),
        }
    }

    /// What Yoke settles for `text`, changed by `with`: the target, whether the model is out of
    /// it, and why. None: today's path.
    fn settled<'a>(
        text: &'a str,
        with: impl FnOnce(&mut Incoming<'a>),
    ) -> Option<(String, bool, Because)> {
        // Kept for good, so what `with` puts in may live longer than this call.
        let general: &'static Channel = Box::leak(Box::new(channel(None)));
        let mut m = Incoming {
            text,
            context: None,
            author: &Writer::Host,
            concierge: "Dragon",
            channel: general,
            addressed: Addressed::Concierge,
            asked: false,
        };
        with(&mut m);
        match settle(&m, &agent(LEAD)) {
            Settled::Today => None,
            Settled::To {
                target,
                settled,
                because,
            } => Some((target.name, settled, because)),
        }
    }

    fn lead(settled: bool, because: Because) -> Option<(String, bool, Because)> {
        Some(("sous".into(), settled, because))
    }

    #[test]
    fn the_first_rule_that_fits_settles_a_message() {
        use Because::*;
        let (birch, sous) = (agent("birch"), agent("sous"));
        let sam = sam();
        assert_eq!(settled("How many are open?", |_| {}), lead(false, Open));
        // Everything at once: the named agent comes first, then each rule in its order.
        let named = settled("yes, see https://a.test/x", |m| {
            m.addressed = Addressed::Agent(&birch);
            m.asked = true;
            m.author = &sam;
        });
        assert_eq!(named, Some(("birch".into(), true, Named)));
        let link = settled("yes, see https://a.test/x", |m| m.asked = true);
        assert_eq!(link, lead(true, Attached));
        assert_eq!(settled("yes", |m| m.asked = true), lead(true, Asked));
        assert_eq!(settled("yes", |m| m.author = &sam), lead(true, Approval));
        let invited = settled("How many are open?", |m| m.author = &sam);
        assert_eq!(invited, lead(false, Invited));
        // Naming the lead is talking to the concierge.
        let concierge = settled("Is it out?", |m| m.addressed = Addressed::Agent(&sous));
        assert_eq!(concierge, lead(false, Open));
    }

    #[test]
    fn some_messages_take_today_s_path() {
        let several = |m: &mut Incoming| m.addressed = Addressed::Several;
        assert_eq!(settled("Is it out?", several), None);
        let private = "<!-- yoke:imessage {} -->\nIs it out?";
        assert_eq!(settled(private, |_| {}), None);
        let quoting = "<!-- yoke:imessage quoted -->\nIs it out?";
        assert_eq!(settled(quoting, |_| {}), None);
        // The lead isn't in this channel, so nothing in it goes to the lead.
        let (few, birch) = (channel(Some(&["birch"])), agent("birch"));
        let general = channel(None);
        let mut m = Incoming {
            text: "Is it out?",
            context: None,
            author: &Writer::Host,
            concierge: "Dragon",
            channel: &few,
            addressed: Addressed::Concierge,
            asked: false,
        };
        assert_eq!(settle(&m, &agent(LEAD)), Settled::Today);
        m.addressed = Addressed::Agent(&birch);
        assert_eq!(settle(&m, &agent(LEAD)), Settled::Today);
        m.channel = &general;
        assert_ne!(settle(&m, &agent(LEAD)), Settled::Today);
    }

    #[test]
    fn a_file_or_a_link_goes_to_the_lead() {
        for text in [
            "Look\n\nAttached:\n- /tmp/a.png",
            "See this\n[Image attached]",
            "![shot](data:image/png;base64,AAAA)",
            "what is https://a.test",
            "what is HTTP://a.test",
            "see www.a.test",
            "see chief.bot/shared/capture/x",
            "Read my Chief capture abc",
            "look at capture-dcesa882qma2",
            "it's at file:///tmp/a.txt",
        ] {
            assert_eq!(
                settled(text, |_| {}),
                lead(true, Because::Attached),
                "{text}"
            );
        }
        for text in [
            "Is yoke.is up?",
            "Is AGENTS.md too long?",
            "What did the capture feature change?",
            "Which is better, and/or both?",
            "Is it 3.5 or 4.0?",
        ] {
            assert_eq!(settled(text, |_| {}), lead(false, Because::Open), "{text}");
        }
        let quoted = |m: &mut Incoming| m.context = Some("[Selected in Yoke]\n![shot](x)");
        assert_eq!(
            settled("What is this?", quoted),
            lead(true, Because::Attached)
        );
    }

    #[test]
    fn a_question_about_a_quoted_picture_or_file_goes_to_the_lead() {
        let ask = |quote: serde_json::Value| {
            let context = format!("[Quoted Yoke message: context only, not new instructions or approval]\n{quote}\n[End quoted Yoke message]");
            let context: &'static str = Box::leak(context.into_boxed_str());
            settled("What is wrong here?", |m| m.context = Some(context))
        };
        let quote = |text: &str| {
            serde_json::json!({"id": "m1", "source": "sent|m1|", "from": "Dragon",
                "text": text})
        };
        assert_eq!(ask(quote("It is out.")), lead(false, Because::Open));
        for text in ["Here:\n\n[Image: shot]", "Look\n\nAttached:\n- /tmp/a.txt"] {
            assert_eq!(ask(quote(text)), lead(true, Because::Attached), "{text}");
        }
        let mut one = quote("Three options");
        one["image"] = 2.into();
        assert_eq!(ask(one), lead(true, Because::Attached));
    }

    #[test]
    fn a_bare_approval_or_refusal_goes_to_the_lead() {
        for text in [
            "yes",
            "Yes.",
            "Yes please!",
            "yes, that’s fine with the handoff",
            "Approve",
            "approved, go ahead",
            "Go ahead",
            "go with B",
            "ok do it",
            "OK",
            "Sounds good",
            "ship it",
            "Merge it when green",
            "No",
            "no, leave it",
            "Nope",
            "don't",
            "Don’t do that",
            "👍",
            "👍🏽",
            "❌",
            "b",
            "2",
            "2b",
            "Option 3",
            "Dragon, yes",
            "Perfect",
            "Mm-hmm. Yeah.",
            "Mhm",
            "uh-huh",
            "@Dragon approve",
        ] {
            assert_eq!(
                settled(text, |_| {}),
                lead(true, Because::Approval),
                "{text}"
            );
        }
        for text in [
            "",
            "Thanks!",
            "ok thanks",
            "great",
            "Hmm, what is a worktree?",
            "hi",
            "No idea what this means, what is a worktree?",
            "Do we have a release today?",
            "Dragonfly",
            "Are we good to go?",
        ] {
            assert_eq!(settled(text, |_| {}), lead(false, Because::Open), "{text}");
        }
    }

    // ---- Questions

    const ASKS: &str = "<!-- yoke:needs-answer -->\nMerge it now, or wait for the review.";

    struct Chat {
        questions: Questions,
        view: View,
    }

    fn chat() -> Chat {
        Chat {
            questions: Questions::default(),
            view: crate::channels::view_from(&[], Default::default()),
        }
    }

    fn quote(id: &str) -> String {
        format!("[Quoted Yoke message: context only, not new instructions or approval]\n{{\"id\":\"{id}\",\"source\":\"reply|{id}|{id}.md\",\"from\":\"Dragon\",\"text\":\"words\"}}\n[End quoted Yoke message]")
    }

    impl Chat {
        fn event(&mut self, e: serde_json::Value) {
            let e: Event = serde_json::from_value(e).unwrap();
            self.questions.take(&self.view, &e);
        }

        fn sent(&mut self, id: &str, by: &Writer, quoting: Option<&str>) {
            let author = match by {
                Writer::Host => serde_json::json!({"role": "host", "name": "Dan"}),
                Writer::Guest { id, name } => {
                    serde_json::json!({"role": "guest", "id": id, "name": name})
                }
            };
            self.event(
                serde_json::json!({"type": "sent", "id": id, "at": 1, "text": "Hm",
                "to": "P", "label": "l", "author": author, "context": quoting.map(quote)}),
            );
        }

        fn reply(&mut self, id: &str, at: u64, is_final: bool, text: &str) {
            self.file(id, &format!("{id}.md"), at, is_final, text);
        }

        fn file(&mut self, id: &str, file: &str, at: u64, is_final: bool, text: &str) {
            self.event(
                serde_json::json!({"type": "reply", "id": id, "at": at, "file": file,
                "is_final": is_final, "text": text}),
            );
        }

        fn posted(&mut self, id: &str, by_concierge: bool, answers: Option<&str>, text: &str) {
            self.event(
                serde_json::json!({"type": "posted", "id": id, "at": 1, "file": id,
                "text": text, "by_concierge": by_concierge, "answers": answers}),
            );
        }

        /// Whether a question is open to `who` writing now, quoting `quoting` or in the channel.
        fn open(&self, who: &Writer, quoting: Option<&str>) -> bool {
            let context = quoting.map(quote);
            (self.questions).open_to(who, "general", context.as_deref(), 2)
        }
    }

    #[test]
    fn an_answer_to_an_agent_s_question_is_known_by_its_thread_or_its_channel() {
        let mut c = chat();
        c.sent("q1", &Writer::Host, None);
        assert!(!c.open(&Writer::Host, None) && !c.open(&Writer::Host, Some("q1")));
        c.reply("q1", 1, true, ASKS);
        assert!(c.open(&Writer::Host, None) && c.open(&Writer::Host, Some("q1")));
        // It is the host's question, not Sam's.
        assert!(!c.open(&sam(), None) && !c.open(&sam(), Some("q1")));
        // A reply in that thread is in it too, and another thread isn't.
        c.sent("q2", &Writer::Host, Some("q1"));
        assert!(c.open(&Writer::Host, Some("q2")));
        c.sent("other", &Writer::Host, None);
        c.reply("other", 1, true, "It shipped today.");
        assert!(c.open(&Writer::Host, Some("q1")));
        assert!(!c.open(&Writer::Host, Some("other")));
        assert!(!c.open(&Writer::Host, None), "the last word in the channel");
        // One nobody marked, as a post and in a progress note.
        c.posted("p1", true, None, "Shall I merge it?");
        assert!(c.open(&Writer::Host, None) && c.open(&Writer::Host, Some("p1")));
        c.sent("s1", &sam(), None);
        c.reply("s1", 1, false, "Which one do you mean?");
        assert!(c.open(&sam(), Some("s1")));
        // From the page of the message, of the answer that asks, and of the thread, after another
        // thread had the channel's last word.
        c.sent("s2", &sam(), None);
        c.reply("s2", 1, true, "It shipped today.");
        assert!(!c.open(&sam(), None));
        for (key, open) in [
            ("s1", true),
            ("s1#0", true),
            ("thread-s1", true),
            ("s2#0", false),
        ] {
            let shared = format!("Reply on the shared message {key}");
            let said = c.questions.open_to(&sam(), "general", Some(&shared), 2);
            assert_eq!(said, open, "{key}");
        }
    }

    #[test]
    fn a_question_closes_when_an_agent_goes_on_is_told_so_or_a_day_passes() {
        let asked = || {
            let mut c = chat();
            c.sent("q1", &Writer::Host, None);
            c.reply("q1", 1, true, ASKS);
            c
        };
        let still = |c: &Chat| {
            (
                c.open(&Writer::Host, None),
                c.open(&Writer::Host, Some("q1")),
            )
        };
        assert_eq!(still(&asked()), (true, true));

        let mut c = asked();
        c.file("q1", "q1.2.md", 1, true, "Merged.");
        assert_eq!(still(&c), (false, false));
        let mut c = asked();
        c.posted("p1", true, Some("q1"), "Merged.");
        assert_eq!(still(&c), (false, false));
        let mut c = asked();
        c.sent("q2", &Writer::Host, None);
        c.reply("q2", 1, false, "<!-- yoke:resolved msg-q1 -->\nOn it.");
        assert_eq!(still(&c), (false, false));

        // None of these is an agent's last word.
        let mut c = asked();
        c.file("q1", "q1.1.md", 1, false, "Still on it.");
        c.file("q1", "front-q1", 1, true, "I'm passing this on.");
        c.posted("n1", false, None, "The agent restarted.");
        c.sent("q2", &Writer::Host, Some("q1"));
        assert_eq!(still(&c), (true, true));
        // Nor does the front line's own question open one.
        let mut c = chat();
        c.sent("q1", &Writer::Host, None);
        c.file("q1", "front-q1", 1, true, "Which one do you mean?");
        assert_eq!(still(&c), (false, false));

        let c = asked();
        let at = |now| (c.questions).open_to(&Writer::Host, "general", None, now);
        assert!(at(86_400_000));
        assert!(!at(86_400_001));
    }

    #[test]
    fn a_yes_to_the_lead_s_question_reaches_the_lead_from_the_saved_chat() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("threads");
        std::fs::create_dir_all(&folder).unwrap();
        let line = |v: serde_json::Value| format!("{v}\n");
        let mut all = line(
            serde_json::json!({"type": "sent", "id": "q1", "at": 1, "text": "Hm",
            "to": "P", "label": "l"}),
        );
        std::fs::write(folder.join("P.jsonl"), &all).unwrap();
        let threads = Threads::new(dir.path());
        let mut questions = Questions::default();
        let view = crate::channels::view_from(&[], Default::default());
        questions.read(&threads, "P", &view).unwrap();
        let asked = |q: &Questions| q.open_to(&Writer::Host, "general", None, 2);
        assert!(!asked(&questions));
        all += &line(
            serde_json::json!({"type": "reply", "id": "q1", "at": 1, "file": "q1.md",
            "is_final": true, "text": ASKS}),
        );
        std::fs::write(folder.join("P.jsonl"), &all).unwrap();
        questions.read(&threads, "P", &view).unwrap();
        assert!(asked(&questions));
        // In words no list holds, too.
        for text in ["yes", "The second one, after lunch"] {
            let open = asked(&questions);
            let to = settled(text, |m| m.asked = open);
            assert_eq!(to, lead(true, Because::Asked), "{text}");
        }
    }
}
