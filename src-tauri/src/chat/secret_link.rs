//! An agent's request for a secret link to one message, answer, task or epic. The agent asks through the
//! outbox and names the host's message that asked for the link; Yoke makes the link the Share
//! dialog would, enters it in the project's audit log, and leaves its address in a private file
//! beside the request, never in the thread. Invite links and room keys can't be asked for.

use super::*;
use crate::item_shares::{Kind, Target, Visibility};
use regex::Regex;
use std::sync::LazyLock;

/// The first line of an outbox file that asks for a secret link.
pub(super) const MARKER: &str = "<!-- yoke:secret-link -->";

/// The kind of a link's entry in the audit log.
const AUDITED: &str = "secret_link";

/// How long after the host's message a link can be made for it, so one ask isn't a standing leave.
const ASKED_WITHIN_MS: u64 = 24 * 60 * 60 * 1000;

const UNREADABLE: &str = "Yoke can't read this request. It takes \"from\", \"asked\" (the owner's message that asked for the link) and one of \"message\", \"answer\", \"task\" or \"epic\", and may take \"visibility\" and \"hide\". Only people make invite links and share room keys";

/// A request, as its outbox file states it after the marker.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    from: String,
    /// The host's message that asked for the link, as `msg-<id>`.
    asked: String,
    #[serde(default)]
    message: Option<String>,
    /// An answer, by the name of its reply file.
    #[serde(default)]
    answer: Option<String>,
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
    /// A message's or answer's sender and words.
    pub author: String,
    pub text: String,
    /// Set when it is to an answer.
    pub answer: Option<Answer>,
}

/// Which answer a link is to. Its target is the answer's own id (`link_id`).
#[derive(Clone, PartialEq)]
pub struct Answer {
    /// The message it answers.
    message: String,
    /// Its reply file.
    file: String,
    /// The hash of its words as recorded, by which the log finds them.
    output: String,
    /// The id an earlier link to it may be saved under: its place among its message's answers,
    /// `id#n`. None when another answer may have stood there, since that link may open that one.
    pub was: Option<String>,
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
    Answer(&'a str),
    Item(Kind, &'a str),
}

impl Request {
    fn named(&self) -> Option<Named<'_>> {
        match (&self.message, &self.answer, &self.task, &self.epic) {
            (Some(m), None, None, None) => Some(Named::Message(m.trim())),
            (None, Some(a), None, None) => Some(Named::Answer(a.trim())),
            (None, None, Some(t), None) => Some(Named::Item(Kind::Task, t.trim())),
            (None, None, None, Some(e)) => Some(Named::Item(Kind::Epic, e.trim())),
            _ => None,
        }
    }
}

/// What the host says in `text` themselves, for the checks below, without the lines they quote. None
/// when anything else in it may be an example or someone else's words: code, a page preview,
/// quotation marks, a link's text, a tag. What is inside those isn't worked out, since a mistake
/// there opens a link to anyone, and the host can write the request again by itself.
fn own_words(text: &str) -> String {
    use crate::item_share_snapshots::{shared_text, without_markers};
    static CODE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?m)`|~~~|^(?: {0,3}\t| {4})[ \t]*\S").unwrap());
    // An apostrophe has a letter on each side.
    static SHOWN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"["“”„«»‹›‘\[\]]|<[a-zA-Z/!]|(?:^|\P{L})['’]|['’](?:\P{L}|$)"#).unwrap()
    });
    let unquoted = |text: String| {
        (text.lines())
            .filter(|line| !line.trim_start().starts_with('>'))
            .collect::<Vec<_>>()
            .join("\n")
    };
    // `shared_text` puts a preview's title in place of its block, and trims the first line's indent.
    if CODE.is_match(&unquoted(without_markers(text))) {
        return String::new();
    }
    let words = unquoted(shared_text(text))
        .replace("[Image omitted]", "")
        .replace("[Attachment omitted]", "");
    if SHOWN.is_match(&words) {
        return String::new();
    }
    words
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
        let item = r"(?:\s+(?:to|for)\s+(?:it|this|that|them|these|those|(?:msg|task|epic)-[\w.-]*\w|(?:this|that|the|your|my|our)\s+(?:[\w-]+\s+){0,3}(?:message|answer|reply|post|update|report|task|epic)))?";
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
    if deleted(events, id) {
        return Ok(Err("that message was deleted".into()));
    }
    let edit = format!("\n\nReply check for {named}.");
    if (events.iter()).any(|e| matches!(e, Event::Posted { text, .. } if text.ends_with(&edit))) {
        return Ok(Err(
            "that post was edited after it was shown, so only the owner can share it, from its Secret link button".into(),
        ));
    }
    if let Some(why) = kept_from_agents(bridge, project, events, (at, event, id), "message")? {
        return Ok(Err(why));
    }
    let target = Target {
        kind: Kind::Message,
        id: id_shown,
    };
    Ok(Ok((target, author, text.clone())))
}

fn deleted(events: &[Event], id: &str) -> bool {
    (events.iter()).any(|e| matches!(e, Event::Cancelled { id: i, deleted: true, .. } if i == id))
}

/// Why only the owner may share `event`, line `at` of the thread, which is message `id` or an
/// answer to it, as `what` says.
fn kept_from_agents(
    bridge: &KitchenBridge,
    project: &Project,
    events: &[Event],
    (at, event, id): (usize, &Event, &str),
    what: &str,
) -> Result<Option<String>> {
    if stays_with_host(events, id) {
        return Ok(Some(format!("only the owner sees that {what}")));
    }
    let dir = bridge.store().dir();
    let view = crate::channels::view(dir, &project.id)?;
    let written = crate::channels::written(dir, &project.id)?.through(&view, events);
    let private = crate::channels::private_at(&view, &written, at, event).is_some();
    Ok(private.then(|| format!("that {what} is in a private channel, so only the owner can share it, from its Secret link button")))
}

/// The files of message `id`'s answers in the order the chat draws them, which numbers each one's
/// `id#n` (`buildTurns` in src/thread.ts): progress first, then the final ones, each by time. A
/// file recorded twice counts once, and a deleted answer not at all. `about` holds the answers to
/// `id` and the cancels. The cases both follow are in test-fixtures/answer-places.json.
fn drawn<'a>(about: &[&'a Event], id: &str) -> Vec<&'a str> {
    let gone: HashSet<&str> = (about.iter())
        .filter_map(|e| match e {
            Event::Cancelled {
                id, deleted: true, ..
            } => Some(id.as_str()),
            _ => None,
        })
        .collect();
    let mut seen = HashSet::new();
    let mut files: Vec<(bool, u64, &str)> = (about.iter())
        .filter_map(|e| match e {
            Event::Reply {
                at, file, is_final, ..
            } if !gone.contains(format!("{id}/{file}").as_str()) && seen.insert(file.as_str()) => {
                Some((*is_final, *at, file.as_str()))
            }
            _ => None,
        })
        .collect();
    files.sort_by_key(|(is_final, at, _)| (*is_final, *at));
    files.into_iter().map(|(_, _, file)| file).collect()
}

/// The id a secret link knows the answer `file` to message `id` by, as the answer's own button
/// does (`answerLinkId` in src/thread.ts): `id#` and 13 digits, from the 32-bit FNV-1a of its key.
fn link_id(id: &str, file: &str) -> String {
    let hash = (format!("reply|{id}|{file}").bytes()).fold(0x811c_9dc5_u32, |hash, byte| {
        (hash ^ u32::from(byte)).wrapping_mul(0x0100_0193)
    });
    format!("{id}#{}", 1_000_000_000_000 + u64::from(hash))
}

/// Where the chat draws the answer `file` to message `id`, the `n` of its `id#n`, and whether
/// another answer may ever have been drawn there: a late progress note or a deletion moves the
/// ones after it, and a deletion can outlast the answer it names.
fn place(events: &[Event], id: &str, file: &str) -> Option<(usize, bool)> {
    let about: Vec<&Event> = (events.iter())
        .filter(|e| match e {
            Event::Reply { id: i, .. } => i == id,
            Event::Cancelled { id: i, .. } => {
                (i.strip_prefix(id)).is_some_and(|rest| rest.starts_with('/'))
            }
            _ => false,
        })
        .collect();
    let n = drawn(&about, id).iter().position(|f| *f == file)?;
    let lost = about.iter().any(|e| {
        let Event::Cancelled { id: gone, .. } = e else {
            return false;
        };
        let named = &gone[id.len() + 1..];
        !(about.iter()).any(|e| matches!(e, Event::Reply { file, .. } if file == named))
    });
    let moved = lost
        || (1..about.len()).any(|upto| {
            let then = drawn(&about[..upto], id);
            then.get(n).is_some_and(|f| *f != file)
        });
    Some((n, moved))
}

/// Whether an answer of a time when a reviewer checked them is an edit, holds one, or is the notice
/// that none came. The chat folds these into the answer they name.
fn reviewed(text: &str) -> bool {
    text.contains("<!-- yoke:reviews ")
        || text.lines().any(|l| {
            l.starts_with("_Reviewer edit: ")
                || l.starts_with("Unreviewed: its reviewer is unavailable.")
        })
}

/// The answer in the reply file `named` as its Secret link button would link it: its target,
/// sender and words, and which answer it is.
#[allow(clippy::type_complexity)]
fn answer(
    bridge: &KitchenBridge,
    project: &Project,
    events: &[Event],
    named: &str,
) -> Result<std::result::Result<(Target, String, String, Answer), String>> {
    let answers: Vec<(usize, &Event, &str)> = (events.iter().enumerate())
        .filter_map(|(at, e)| match e {
            Event::Reply { id, file, .. } if file == named => Some((at, e, id.as_str())),
            _ => None,
        })
        .collect();
    let missing = || {
        Ok(Err(format!(
            "there is no answer {named:?} in this project's chat. Name it by its reply file, like <id>.md, once the chat shows it"
        )))
    };
    let Some(&(at, event, id)) = answers.first() else {
        return missing();
    };
    if answers.iter().any(|(_, _, i)| *i != id) {
        return Ok(Err(format!(
            "more than one message has an answer named {named:?}"
        )));
    }
    let asked = events.iter().find_map(|e| match e {
        Event::Sent {
            id: i,
            to,
            label,
            cook,
            author,
            ..
        } if i == id && matches!(author.role, Role::Host | Role::Guest) => Some((to, label, cook)),
        _ => None,
    });
    let (
        Some((to, label, cook)),
        Event::Reply {
            text,
            from,
            is_final,
            ..
        },
    ) = (asked, event)
    else {
        return missing();
    };
    if deleted(events, id) {
        return Ok(Err("the message it answers was deleted".into()));
    }
    let Some((n, moved)) = place(events, id, named) else {
        return Ok(Err("that answer was deleted".into()));
    };
    if let Some(why) = kept_from_agents(bridge, project, events, (at, event, id), "answer")? {
        return Ok(Err(why));
    }
    if (events.iter())
        .any(|e| matches!(e, Event::Reply { id: i, text, .. } if i == id && reviewed(text)))
    {
        return Ok(Err(
            "a reviewer edited an answer to that message, so only the owner can share it, from its Secret link button".into(),
        ));
    }
    let words = post_body(text);
    if (!is_final && text.starts_with(front_desk::RECEIPT))
        || crate::item_share_snapshots::shared_text(words).is_empty()
    {
        return Ok(Err("the chat shows no words of that answer to share".into()));
    }
    let author = match (from, cook) {
        (Some(from), _) => from.clone(),
        (None, Some(_)) => label.clone(),
        (None, None) if *to == project.id => agent::chief(project).to_string(),
        (None, None) => (bridge.store().get_project(to))
            .map_or_else(|_| label.clone(), |p| agent::chief(&p).to_string()),
    };
    let target = Target {
        kind: Kind::Message,
        id: link_id(id, named),
    };
    let which = Answer {
        message: id.to_string(),
        file: named.to_string(),
        output: crate::audit::hash(text),
        was: (!moved).then(|| format!("{id}#{n}")),
    };
    Ok(Ok((target, author, words.to_string(), which)))
}

/// How an entry in the audit log names an item.
fn item_name(ask: &LinkAsk) -> String {
    if let Some(a) = &ask.answer {
        return format!("the answer {} to msg-{}", a.file, a.message);
    }
    let id = ask.target.id.as_str();
    let short = &id[id.rfind('-').map_or(0, |i| i + 1)..];
    match ask.target.kind {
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
            // Neither logged nor handed over once stopped: the read after Resume finds this link.
            Ok(done) if deliver() => done,
            Ok(_) | Err(LinkRefusal::Stopped) => return Ok(false),
            Err(LinkRefusal::No(why)) => {
                // Asked once, so the reason is left and the file is done with, or neither.
                if !deliver() {
                    return Ok(false);
                }
                // Not "made": one made as Stop came may be live though its request is now refused.
                let why = format!("No link was given: {}.", why.trim_end_matches('.'));
                agent::tell_session(bridge, project, &from, (&post.file, None), &why, &|| true);
                return Ok(true);
            }
        };
        let name = item_name(&ask);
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
            let posted = (ask.target.id.strip_suffix("#0")).filter(|_| ask.answer.is_none());
            fact.link = Some(match (ask.target.kind, posted, &ask.answer) {
                (Kind::Message, _, Some(a)) => format!("message:{}", a.message),
                (Kind::Message, Some(id), _) => format!("posted:{id}"),
                (Kind::Message, None, _) => format!("message:{}", ask.target.id),
                (Kind::Task, ..) => format!("task:{}", ask.target.id),
                (Kind::Epic, ..) => format!("epic:{}", ask.target.id),
            });
            // How the log finds a post's or an answer's words (`audit::words`).
            fact.output = match &ask.answer {
                Some(a) => Some(a.output.clone()),
                None => posted.map(|_| crate::audit::hash(&ask.text)),
            };
            crate::audit::record(dir, &project.id, &[fact])?;
        }
        // An answer shares its message's id, so say which of them this is.
        let whose = match ask.target.kind {
            Kind::Message if ask.answer.is_some() => format!(
                ", {}'s answer alone and not the message it answers,",
                ask.author
            ),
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
            return no("the owner's message doesn't plainly ask for a link anyone can open, or also has code, quotation marks, brackets or a page preview in it. Ask for one for members, or have the owner write a message like: Send me a public link to it".into());
        }
        if !hide && (visibility == Visibility::Members || !asks_to_show(&words)) {
            return no("Hide sensitive data goes off only on a link for anyone, and only when the owner's message says it, like: Turn off Hide sensitive data".into());
        }
        let (target, author, text, answer) = match named {
            Named::Message(named) => match message(bridge, project, &events, named)? {
                Ok((target, author, text)) => (target, author, text, None),
                Err(why) => return no(why),
            },
            Named::Answer(named) => match answer(bridge, project, &events, named)? {
                Ok((target, author, text, which)) => (target, author, text, Some(which)),
                Err(why) => return no(why),
            },
            Named::Item(kind, named) => match links.find(&project.id, kind, named) {
                Ok(target) => (target, String::new(), String::new(), None),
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
            answer,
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
