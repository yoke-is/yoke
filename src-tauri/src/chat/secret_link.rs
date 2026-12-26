//! An agent's request for a secret link to one message, task or epic. The agent asks through the
//! outbox and names the host's message that asked for the link; Yoke makes the link the Share
//! dialog would, enters it in the project's audit log, and leaves its address in a private file
//! beside the request, never in the thread. Invite links and room keys can't be asked for.

use super::*;
use crate::item_shares::{Kind, Target, Visibility};
use regex::{Captures, Regex};
use std::sync::LazyLock;

/// The first line of an outbox file that asks for a secret link.
pub(super) const MARKER: &str = "<!-- yoke:secret-link -->";

/// The kind of a link's entry in the audit log.
const AUDITED: &str = "secret_link";

/// How long after the host's message a link can be made for it, so one ask isn't a standing leave.
const ASKED_WITHIN_MS: u64 = 24 * 60 * 60 * 1000;

const UNREADABLE: &str = "Yoke can't read this request. It takes \"from\", \"asked\" (the owner's message that asked for the link) and one of \"message\", \"task\" or \"epic\", and may take \"visibility\" and \"hide\". Only people make invite links and share room keys";

/// A request, as its outbox file states it after the marker.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    from: String,
    /// The host's message that asked for the link, as `msg-<id>`.
    asked: String,
    #[serde(default)]
    message: Option<String>,
    #[serde(default)]
    task: Option<String>,
    #[serde(default)]
    epic: Option<String>,
    #[serde(default)]
    visibility: Option<Visibility>,
    #[serde(default)]
    hide: Option<bool>,
}

/// A link to make: an item of `project`, for whom, and whether it hides sensitive data.
#[derive(Clone, PartialEq)]
pub struct LinkAsk {
    pub project: String,
    pub target: Target,
    pub visibility: Visibility,
    pub hide: bool,
    /// A message's sender and words.
    pub author: String,
    pub text: String,
}

/// The link, as the app made it or found it.
#[derive(Clone)]
pub struct LinkMade {
    pub url: String,
    /// The item had this link already.
    pub existing: bool,
    /// The project's links live apart from its room, so one for members opens for the host alone.
    pub owner_only: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum LinkRefusal {
    /// Final: the agent is told, and the file is taken.
    No(String),
    /// Everything is stopped: the file waits for Resume.
    Stopped,
}

/// Finds the task or epic an agent named, and makes links. The app gives one at launch.
pub trait Links: Send + Sync {
    fn find(&self, project: &str, kind: Kind, named: &str) -> std::result::Result<Target, String>;
    fn make(&self, ask: &LinkAsk) -> std::result::Result<LinkMade, LinkRefusal>;
}

/// What the request names, before a task or epic is looked up.
enum Named<'a> {
    Message(&'a str),
    Item(Kind, &'a str),
}

impl Request {
    fn named(&self) -> Option<Named<'_>> {
        match (&self.message, &self.task, &self.epic) {
            (Some(m), None, None) => Some(Named::Message(m.trim())),
            (None, Some(t), None) => Some(Named::Item(Kind::Task, t.trim())),
            (None, None, Some(e)) => Some(Named::Item(Kind::Epic, e.trim())),
            _ => None,
        }
    }
}

/// What the host says in `text` themselves, for the checks below. What they quote is someone else's,
/// and code is an example: with a block of it anywhere there are no such words, since what is in it
/// can't be told from a request once it is cut into lines. That is read from the message as written:
/// `shared_text` puts a page preview's title in place of its block, and trims the first line.
fn own_words(text: &str) -> String {
    use crate::item_share_snapshots::{shared_text, without_markers};
    let unquoted = |text: String| {
        (text.lines())
            .filter(|line| !line.trim_start().starts_with('>'))
            .collect::<Vec<_>>()
            .join("\n")
    };
    if has_code_block(&unquoted(without_markers(text))) {
        return String::new();
    }
    // Code within a line, words in quotes and a link's text each stay in one piece: no sentence
    // starts or ends inside, so none of it is taken for a whole one.
    static PIECE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"`[^`\n]+`|\[[^\]\n]*\]|"[^"]*"|“[^”]*”"#).unwrap());
    let whole = |c: &Captures| c[0].replace(['.', '!', '?', '\n'], " ");
    (PIECE.replace_all(&unquoted(shared_text(text)), whole)).into_owned()
}

fn indented(line: &str) -> bool {
    let text = line.trim_start_matches([' ', '\t']);
    let indent = &line[..line.len() - text.len()];
    !text.is_empty() && (indent.contains('\t') || indent.len() >= 4)
}

/// Whether any code in `words` takes more than part of one line: an indented line, a fence, a
/// `<pre>` or `<code>`, or a backtick left once each `word` in backticks is taken out.
fn has_code_block(words: &str) -> bool {
    static INLINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"`[^`\n]+`").unwrap());
    static BLOCK: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)`|~~~|<(?:pre|code)\b").unwrap());
    words.lines().any(indented) || BLOCK.is_match(&INLINE.replace_all(words, ""))
}

/// The sentences of `words`; none when a "no", "not" or the like is anywhere in them. What the
/// checks below let through can't be taken back once someone has read it, so each takes only a
/// sentence that is itself the request, put one of a few ways, and any other wording is refused.
fn plain_sentences(words: &str) -> Vec<&str> {
    static NO: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\b(?:no|not|non|none|nobody|never|nothing|cannot|without|avoid|unless|instead|rather|only|\w+n['’]t|(?:ca|do|wo|is|are|was|did|does|must|should|would|could)nt)\b").unwrap()
    });
    if NO.is_match(words) {
        return Vec::new();
    }
    // The dot in `task-760w.1` ends nothing.
    static END: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[.!?]+(?:\s|$)|\n").unwrap());
    END.split(words).map(str::trim).collect()
}

/// What a sentence of the host's asks for, when the whole of it is a request for a link anyone can
/// open ("make me a public link", "I'd like a link to that task that anyone can open, please",
/// "make the link public"): whether it also asks for Hide sensitive data off. None for any other
/// sentence: nothing may come before or after the request but what is listed here.
fn public_link_request(sentence: &str) -> Option<bool> {
    static REQUEST: LazyLock<Regex> = LazyLock::new(|| {
        let ask = r"(?:{do}(?:make|send|give|get|create|share)\s+(?:me\s+|us\s+)?|{hail}(?:i|we)(?:\s+(?:need|want|would\s+like)|['’]d\s+like)\s+)(?:an?\s+|the\s+)?";
        let link = r"(?:secret\s+|share\s+|shareable\s+)?link";
        let item = r"(?:\s+(?:to|for)\s+(?:it|this|that|them|these|those|(?:msg|task|epic)-[\w.-]*\w|(?:this|that|the|your|my|our)\s+(?:[\w-]+\s+){0,3}(?:message|post|update|report|task|epic)))?";
        let anyone = r"\s+(?:that\s+|which\s+|so\s+)?(?:any ?one|any ?body)(?:\s+with\s+(?:it|the\s+link))?\s+can\s+(?:open|see|view|read|use)(?:\s+it)?";
        let off = r"(?:,?\s+(?:with|and)\s+(?P<off>hide\s+sensitive\s+data\s+(?:turned\s+|switched\s+)?off|(?:turn|switch)\s+off\s+hide\s+sensitive\s+data))?";
        whole(&format!(
            r"(?:{ask}public\s+{link}{item}|{ask}{link}{item}{anyone}{item}|{{do}}make\s+(?:the|that|this)\s+link\s+public){off}"
        ))
    });
    let request = REQUEST.captures(sentence)?;
    Some(request.name("off").is_some())
}

/// `request` as a whole sentence, where `{hail}` stands for a greeting and an @name before it, and
/// `{do}` for those and "can you" or the like.
fn whole(request: &str) -> Regex {
    let hail = r"(?:(?:hi|hey|hello|ok|okay|yes|please|pls|and|now|also|@[\w-]+)[\s,]+)*";
    let you = r"(?:(?:(?:can|could|would|will)\s+you|(?:i\s+(?:need|want)|i['’]d\s+like)\s+you\s+to)\s+(?:please\s+)?)?";
    let request = (request.replace("{do}", &format!("{hail}{you}"))).replace("{hail}", hail);
    Regex::new(&format!(
        r"(?i)^{request}(?:,?\s+(?:please|pls|thanks|too|now))*$"
    ))
    .unwrap()
}

/// Whether the host's own words ask for a link that opens for more than the project's members. The
/// agent reads what was meant, and this keeps it to what was said.
fn asks_for_anyone(words: &str) -> bool {
    (plain_sentences(words).into_iter()).any(|s| public_link_request(s).is_some())
}

/// Whether the host's own words ask for such a link to leave sensitive data showing: in the same
/// sentence, or in one of its own.
fn asks_to_show(words: &str) -> bool {
    static OFF: LazyLock<Regex> = LazyLock::new(|| {
        whole(
            r"{do}(?:turn|switch)\s+off\s+hide\s+sensitive\s+data(?:\s+(?:on|for)\s+(?:it|this|that|the\s+link))?",
        )
    });
    (plain_sentences(words).into_iter())
        .any(|s| OFF.is_match(s) || public_link_request(s) == Some(true))
}

/// The words of the host's own message `asked` in `events`, or why it can't be asked for by it.
fn host_ask<'a>(
    events: &'a [Event],
    asked: &str,
    now: u64,
) -> std::result::Result<(&'a str, &'a Author), String> {
    let id = asked.trim().strip_prefix("msg-").unwrap_or_default();
    let found = events.iter().find_map(|e| match e {
        Event::Sent {
            id: i,
            at,
            text,
            author,
            unwatched: false,
            ..
        }
        | Event::Steered {
            id: i,
            at,
            text,
            author,
            ..
        } if i == id => Some((*at, text, author)),
        _ => None,
    });
    let Some((at, text, author)) = found.filter(|(_, _, a)| a.role == Role::Host) else {
        return Err("\"asked\" must be a message the project's owner wrote in this chat. Yoke makes no link for anyone else".into());
    };
    if withdrawn(events, id) {
        return Err("the owner cancelled the message that asked for it".into());
    }
    if now.saturating_sub(at) > ASKED_WITHIN_MS {
        return Err("the owner's message that asked for it is more than a day old".into());
    }
    Ok((text, author))
}

fn withdrawn(events: &[Event], id: &str) -> bool {
    (events.iter()).any(|e| matches!(e, Event::Cancelled { id: i, .. } if i == id))
}

/// The message `named` as the Share dialog would link it: its target, sender and words.
fn message(
    bridge: &KitchenBridge,
    project: &Project,
    events: &[Event],
    named: &str,
) -> Result<std::result::Result<(Target, String, String), String>> {
    let Some(id) = named
        .strip_prefix("msg-")
        .filter(|i| !i.is_empty() && !i.contains('#'))
    else {
        return Ok(Err("name the message as msg-<id>".into()));
    };
    let found = events.iter().enumerate().find_map(|(at, e)| match e {
        Event::Sent {
            id: i,
            text,
            author,
            ..
        }
        | Event::Steered {
            id: i,
            text,
            author,
            ..
        } if i == id && matches!(author.role, Role::Host | Role::Guest) => {
            let name = author.name.trim();
            let name = match (name, author.role) {
                ("", Role::Host) => "Owner",
                ("", _) => "Invited person",
                _ => name,
            };
            Some((at, e, id.to_string(), name.to_string(), text))
        }
        // The chat keys a post by its first line, `#0`, and its link with it.
        Event::Posted { id: i, text, .. } if i == id => {
            let name = agent::chief(project).to_string();
            Some((at, e, format!("{id}#0"), name, text))
        }
        _ => None,
    });
    let Some((at, event, id_shown, author, text)) = found else {
        return Ok(Err(format!("there is no {named} in this project's chat")));
    };
    let deleted = |e: &Event| matches!(e, Event::Cancelled { id: i, deleted: true, .. } if i == id);
    if events.iter().any(deleted) {
        return Ok(Err("that message was deleted".into()));
    }
    let edit = format!("\n\nReply check for {named}.");
    if (events.iter()).any(|e| matches!(e, Event::Posted { text, .. } if text.ends_with(&edit))) {
        return Ok(Err(
            "that post was edited after it was shown, so only the owner can share it, from its Secret link button".into(),
        ));
    }
    if stays_with_host(events, id) {
        return Ok(Err("only the owner sees that message".into()));
    }
    let dir = bridge.store().dir();
    let view = crate::channels::view(dir, &project.id)?;
    let written = crate::channels::written(dir, &project.id)?;
    if crate::channels::private_at(&view, &written, at, event).is_some() {
        return Ok(Err(
            "that message is in a private channel, so only the owner can share it, from its Secret link button".into(),
        ));
    }
    let target = Target {
        kind: Kind::Message,
        id: id_shown,
    };
    Ok(Ok((target, author, text.clone())))
}

/// How an entry in the audit log names an item.
fn item_name(target: &Target) -> String {
    let id = target.id.as_str();
    let short = &id[id.rfind('-').map_or(0, |i| i + 1)..];
    match target.kind {
        Kind::Message => format!("msg-{}", id.trim_end_matches("#0")),
        Kind::Task => format!("task-{short}"),
        Kind::Epic => format!("epic-{short}"),
    }
}

/// Who a link opens for, as the agent and the audit log read it.
fn opens_for(ask: &LinkAsk, owner_only: bool) -> &'static str {
    match (ask.visibility, ask.hide, owner_only) {
        (Visibility::Members, _, false) => "only signed-in project members can open",
        (Visibility::Members, _, true) => "only the owner can open",
        (Visibility::Anyone, true, _) => "anyone with it can open, with sensitive data hidden",
        (Visibility::Anyone, false, _) => "anyone with it can open, with sensitive data showing",
    }
}

impl Threads {
    /// Has agents' secret links made by `links`. The first one given stays.
    pub fn make_links_with(&self, links: Arc<dyn Links>) {
        let _ = self.links.set(links);
    }

    /// Answers an agent's request for a secret link from `project`'s outbox, and says whether its
    /// file is done with: not while everything is stopped. The thread is told nothing: a refusal
    /// goes beside the file (`agent::tell_session`), and the link in a private file there. An error
    /// is "couldn't check" or "couldn't leave it", and the file waits for the next read, which
    /// finds the same link.
    pub(super) fn agent_link(
        &self,
        bridge: &KitchenBridge,
        project: &Project,
        post: &Outgoing,
        deliver: &dyn Fn() -> bool,
    ) -> Result<bool> {
        let body = post.text.strip_prefix(MARKER).unwrap_or_default().trim();
        let request = serde_json::from_str::<Request>(body).ok();
        let from = request.as_ref().map_or("", |r| r.from.trim()).to_string();
        let answer = match request {
            Some(request) => self.link_for(bridge, project, &request, &from)?,
            None => Err(LinkRefusal::No(UNREADABLE.into())),
        };
        let (ask, asker, asked, made) = match answer {
            Ok(done) => done,
            Err(LinkRefusal::Stopped) => return Ok(false),
            Err(LinkRefusal::No(why)) => {
                let why = format!("No link was made: {}.", why.trim_end_matches('.'));
                agent::tell_session(bridge, project, &from, (&post.file, None), &why, deliver);
                return Ok(true);
            }
        };
        let name = item_name(&ask.target);
        let opens = opens_for(&ask, made.owner_only);
        // Entered before the agent has the link, which it doesn't get when this fails.
        let entry = crate::audit::hash(&format!("{}\n{}", post.file, post.text));
        let dir = bridge.store().dir();
        let entered = |e: &crate::audit::Entry| {
            e.kind == AUDITED && e.input.as_deref() == Some(entry.as_str())
        };
        if !(crate::audit::read(dir, &project.id)?.entries.iter()).any(entered) {
            let got = if made.existing {
                "was given the secret link"
            } else {
                "made a secret link"
            };
            let mut fact = crate::audit::Fact::new(
                now_ms(),
                AUDITED,
                format!("{from} {got} to {name} that {opens}, asked for in {asked}"),
                crate::audit::Actor::agent(&from),
            );
            fact.agent = Some(from.clone());
            fact.requester = Some(asker);
            fact.input = Some(entry);
            let posted = ask.target.id.strip_suffix("#0");
            fact.link = Some(match (ask.target.kind, posted) {
                (Kind::Message, Some(id)) => format!("posted:{id}"),
                (Kind::Message, None) => format!("message:{}", ask.target.id),
                (Kind::Task, _) => format!("task:{}", ask.target.id),
                (Kind::Epic, _) => format!("epic:{}", ask.target.id),
            });
            // How the log finds a post's words (`audit::words`).
            fact.output = posted.map(|_| crate::audit::hash(&ask.text));
            crate::audit::record(dir, &project.id, &[fact])?;
        }
        // An answer shares its message's id, so say which of them this is.
        let whose = match ask.target.kind {
            Kind::Message => format!(
                ", {}'s own message and none of the answers to it,",
                ask.author
            ),
            _ => String::new(),
        };
        let note = format!(
            "{}\nThis link to {name}{whose} is one {opens}. Give it only to the owner, in a chat nobody else reads, then delete this file.",
            made.url
        );
        bridge.note_outbox(project, &post.file, OutboxNote::Link, &note)?;
        Ok(true)
    }

    /// The link `request` from agent `from` asks for, with who asked for it and in which message.
    #[allow(clippy::type_complexity)]
    fn link_for(
        &self,
        bridge: &KitchenBridge,
        project: &Project,
        request: &Request,
        from: &str,
    ) -> Result<std::result::Result<(LinkAsk, String, String, LinkMade), LinkRefusal>> {
        let no = |why: String| Ok(Err(LinkRefusal::No(why)));
        let Some(named) = request.named() else {
            return no(UNREADABLE.into());
        };
        if !matches!(
            agent::member(bridge, project, from)?,
            agent::Member::Agent | agent::Member::Session
        ) {
            return no("\"from\" isn't an agent of this project".into());
        }
        let Some(links) = self.links.get() else {
            return no("Yoke can't make links right now".into());
        };
        let events = self.load(&project.id)?;
        let (words, asker) = match host_ask(&events, &request.asked, now_ms()) {
            Ok(found) => found,
            Err(why) => return no(why),
        };
        let words = own_words(words);
        let visibility = request.visibility.unwrap_or(Visibility::Members);
        let hide = request.hide.unwrap_or(true);
        if visibility == Visibility::Anyone && !asks_for_anyone(&words) {
            return no("the owner's message doesn't plainly ask for a link anyone can open, or has a code block in it. Ask for one for members, or have the owner write a message like: Send me a public link to it".into());
        }
        if !hide && (visibility == Visibility::Members || !asks_to_show(&words)) {
            return no("Hide sensitive data goes off only on a link for anyone, and only when the owner's message says it, like: Turn off Hide sensitive data".into());
        }
        let (target, author, text) = match named {
            Named::Message(named) => match message(bridge, project, &events, named)? {
                Ok(found) => found,
                Err(why) => return no(why),
            },
            Named::Item(kind, named) => match links.find(&project.id, kind, named) {
                Ok(target) => (target, String::new(), String::new()),
                Err(why) => return no(why),
            },
        };
        let ask = LinkAsk {
            project: project.id.clone(),
            target,
            visibility,
            hide,
            author,
            text,
        };
        let asker = match asker.name.trim() {
            "" => "Owner",
            name => name,
        };
        Ok(links.make(&ask).map(|made| {
            let asked = request.asked.trim().to_string();
            (ask, asker.to_string(), asked, made)
        }))
    }
}

#[cfg(test)]
mod tests;
