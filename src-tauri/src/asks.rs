//! What is waiting on the person: an agent stopped at a numbered choice on
//! its screen (a permission prompt, a picker), answered in one click, and a
//! task labelled `needs-you` or `one-reading` on a project's board, answered with a comment.
//! Before a key is pressed the screen is read again and must still show the
//! same ask.

use regex::Regex;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

/// The board label for a task only the project's person can move forward.
pub const NEEDS_YOU: &str = "needs-you";
/// The board label for a task held until two people agree one reading of their asks: it waits on
/// a person too.
pub const ONE_READING: &str = "one-reading";

/// Whether an open bead with `labels` waits on a person, as the Board's `needsYou` reads it.
pub fn waits_on_person(labels: &[String]) -> bool {
    labels.iter().any(|l| l == NEEDS_YOU || l == ONE_READING)
}
/// Lines of the agent's screen kept with a prompt, so the person sees what it is about.
const EXCERPT_LINES: usize = 12;
const MAX_OPTIONS: usize = 9;
/// How much of a line must still be on screen for a key to be pressed.
pub const EXPECT_CHARS: usize = 200;
/// How Claude Code labels the way out of an optional offer or tip ("Teach auto mode about your
/// environment?"). A permission prompt's way out reads "No, …", so an option that is exactly one
/// of these marks an offer nobody has to answer.
const DISMISSALS: [&str; 2] = ["not now", "don't show again"];

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    /// A choice on an agent's screen; answered by pressing the option's number.
    Prompt,
    /// A `needs-you` or `one-reading` task; answered with a comment the Concierge passes on.
    Task,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Ask {
    pub id: String,
    pub project: String,
    pub kind: Kind,
    /// The agent whose screen shows the prompt; empty for a task.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub agent: String,
    /// The `needs-you` or `one-reading` task.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bead: Option<String>,
    pub question: String,
    /// What the prompt is about, as plain lines (see [`Prompt::subject`]).
    #[serde(skip_serializing_if = "String::is_empty")]
    pub subject: String,
    /// The screen around a prompt, verbatim.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub excerpt: String,
    /// A prompt's options, in order; option `i` is answered with key `i + 1`. Empty for a
    /// prompt whose first lines may be off screen (see [`Prompt::answerable`]).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<String>,
    /// A question that takes several answers (see [`Prompt::multi_select`]): it has no options.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub multi_select: bool,
    /// An offer the agent's tool makes that nothing waits on (see [`Prompt::optional`]).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub optional: bool,
    /// Whether the project's lead has it or the person does (`prompt_route`); none when no lead can.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route: Option<crate::prompt_route::Route>,
}

impl Ask {
    /// Whether it waits on the person: not an optional offer or tip, which waits on nobody, nor a
    /// prompt the project's lead has or just answered (`forPerson` in `src/promptLogic.ts`).
    pub fn for_person(&self) -> bool {
        use crate::prompt_route::Route;
        !self.optional && !matches!(self.route, Some(Route::Lead | Route::Answered))
    }
}

/// A numbered choice on a screen: the question above it and each option's
/// label (which is also what must still be on screen to press it).
#[derive(Debug, Clone, PartialEq)]
pub struct Prompt {
    pub question: String,
    pub options: Vec<String>,
    pub excerpt: String,
    /// What the prompt is about: the lines above its options, without the
    /// box, the cursor or anything that ticks while it waits.
    pub subject: String,
    /// The most specific line of the subject as it is on screen (the
    /// command, the file): what must still show for a key to be pressed.
    pub anchor: String,
    /// The open corner or rule that starts the prompt is on screen.
    pub topped: bool,
    /// Its options are boxes to tick: pressing a number only ticks one and nothing submits,
    /// so it is shown without options.
    pub multi_select: bool,
    /// An optional offer or tip (one option is a [`DISMISSALS`] label): the agent isn't stopped
    /// on the person, so it is never shown as waiting on them. Its subject is its own box only,
    /// without the reply above it.
    pub optional: bool,
}

impl Prompt {
    /// Whether `later`, read from the same screen since, is this prompt still: only the excerpt,
    /// which holds the screen as it was with any countdown, may differ.
    pub fn is_still(&self, later: &Prompt) -> bool {
        let excerpt = later.excerpt.clone();
        *later
            == Prompt {
                excerpt,
                ..self.clone()
            }
    }

    /// This prompt as it may be offered, with no options when what it asks about may start
    /// above the screen. Claude Code draws a rule over every prompt, so one without it is cut
    /// off; Codex draws none, so only its prompts keep their options then. `backend` (asked only
    /// when no top is on screen) is the agent's, as kitchen names it.
    pub fn answerable(mut self, backend: impl FnOnce() -> Option<String>) -> Self {
        // No options also changes the ask's id, so an id from before the cut doesn't match.
        if !self.topped && backend().as_deref() != Some("codex") {
            self.options.clear();
        }
        self
    }
}

/// A status line that changes while a prompt waits, by its shape: one ending
/// in a parenthesised note that offers the interrupt key ("Working (3s • esc
/// to interrupt)", "… (esc to cancel, 5s)"), or a spinner frame and one word
/// with an ellipsis ("✻ Thinking…", "· Thinking… (12s)"). Content that
/// merely mentions these ("grep 'esc to'", "* Update the handler…") stays.
/// A status line with neither shape ("Working (3s)") is not recognised.
fn ticking(line: &str) -> bool {
    static SHAPES: OnceLock<[Regex; 2]> = OnceLock::new();
    let [hint, spinner] = SHAPES.get_or_init(|| {
        [
            Regex::new(r"\((?:[^()]*[\s,·•])?esc to [a-z]+[^()]*\)\s*$").expect("valid"),
            Regex::new(r"^[·*✻✶✳✢✽⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] \S+…(?:\s*\(.*\))?$").expect("valid"),
        ]
    });
    hint.is_match(line) || spinner.is_match(line)
}

/// Claude Code's own countdown in a permission prompt, wrapped or not: "⚠ Claude Code will
/// automatically block this request in 1:58, to avoid holding up an unattended session". Only the
/// whole sentence on lines of its own counts, so a command that quotes part of it stays as it is.
fn countdown() -> &'static Regex {
    static SHAPE: OnceLock<Regex> = OnceLock::new();
    SHAPE.get_or_init(|| {
        let words = |s: &str| s.replace(' ', r"\s+");
        let before = words("⚠ Claude Code will automatically block this request in ");
        let after = words(", to avoid holding up an unattended session");
        Regex::new(&format!(r"(?m)^({before})\d[\d:hms ]*({after})$")).expect("valid")
    })
}

/// A line drawn across the screen to open a prompt that has no side bars. Claude Code's
/// full-screen renderer (CLAUDE_CODE_NO_FLICKER) opens a plan prompt with ▔.
fn rule(line: &str) -> bool {
    let t = line.trim();
    t.chars().count() >= 8 && t.chars().all(|c| "─━▔".contains(c))
}

/// An arrow that marks lines scrolled out of a frame: one at the end of a line ("… ↓"), or a
/// count ("↑ 3 more lines").
fn scrolled(line: &str) -> bool {
    let t = line.trim();
    t.ends_with(['↑', '↓']) || (t.starts_with(['↑', '↓']) && t.contains(" more line"))
}

/// A dashed line around what a prompt asks about (the command, the plan), inside the prompt.
fn dashes(line: &str) -> bool {
    let t = line.trim();
    t.chars().count() >= 8 && t.chars().all(|c| c == '╌')
}

/// A line inside a box's side bars.
fn boxed(line: &str) -> bool {
    line.trim_start().starts_with(['│', '┃'])
}

fn border(line: &str) -> bool {
    line.chars().all(|c| "─━═╌-_ ╭╮╰╯".contains(c))
}

/// A screen line without the box drawn around a prompt.
fn inner(line: &str) -> &str {
    line.trim().trim_matches(['│', '┃', '|']).trim()
}

fn cursor(line: &str) -> bool {
    inner(line).starts_with(['❯', '>', '›'])
}

/// `│ ❯ 2. Yes, and don't ask again │` → (2, "Yes, and don't ask again").
fn option(line: &str) -> Option<(usize, String)> {
    let s = inner(line).trim_start_matches(['❯', '>', '›']).trim_start();
    let (n, rest) = s.split_once(". ")?;
    let n: usize = n.parse().ok()?;
    let label = rest.trim();
    ((1..=MAX_OPTIONS).contains(&n) && !label.is_empty()).then(|| (n, label.to_string()))
}

/// A line's text after any side bar, and how far it is indented there.
fn column(line: &str) -> (usize, &str) {
    let s = line.trim_start().strip_prefix(['│', '┃']).unwrap_or(line);
    let text = s.trim_start();
    (s.chars().count() - text.chars().count(), text)
}

/// Where an option's label starts: `   2. Yes` → 6.
fn label_column(line: &str) -> usize {
    let (indent, text) = column(line);
    let label = text.trim_start_matches(['❯', '>', '›']).trim_start();
    let number = label
        .split_once(". ")
        .map_or(0, |(n, _)| n.chars().count() + 2);
    indent + text.chars().count() - label.chars().count() + number
}

/// The rest of an option on the lines under it: a label that wraps, or an AskUserQuestion
/// description. It is indented at least as far as `opt`'s label.
fn continues(line: &str, opt: &str) -> bool {
    let (indent, text) = column(line);
    !text.is_empty()
        && option(line).is_none()
        && !border(line)
        && !ticking(text)
        && indent >= label_column(opt)
}

/// The last numbered choice on the screen, if its options run 1, 2, 3… with
/// a cursor on one of them and a question above. Anything else is not a prompt.
pub fn prompt(screen: &[String]) -> Option<Prompt> {
    let last = screen.iter().rposition(|l| option(l).is_some())?;
    // Options run up from the last one, each with any lines that continue it; lines that no
    // option above takes end the walk.
    let mut first = last;
    let mut i = last;
    while i > 0 {
        i -= 1;
        if option(&screen[i]).is_some() {
            if !(i + 1..first).all(|j| continues(&screen[j], &screen[i])) {
                break;
            }
            first = i;
            // A prompt's options start at 1: anything above is its question, or older output.
            if option(&screen[i]).is_some_and(|(n, _)| n == 1) {
                break;
            }
        } else if screen[i].trim().is_empty() || border(&screen[i]) {
            break;
        }
    }
    let mut end = last;
    while end + 1 < screen.len() && continues(&screen[end + 1], &screen[last]) {
        end += 1;
    }
    // Each option with its continuation lines, joined as one label.
    let mut opts: Vec<(usize, String)> = Vec::new();
    for l in &screen[first..=end] {
        match (option(l), opts.last_mut()) {
            (Some(o), _) => opts.push(o),
            (None, Some((_, label))) => {
                label.push(' ');
                label.push_str(inner(l));
            }
            (None, None) => return None,
        }
    }
    let block = &screen[first..=end];
    if opts.len() < 2 || opts.iter().enumerate().any(|(i, (n, _))| *n != i + 1) {
        return None;
    }
    if !block.iter().any(|l| cursor(l)) {
        return None;
    }
    let asked =
        (0..first).rfind(|&i| !inner(&screen[i]).is_empty() && !border(inner(&screen[i])))?;
    let question = &screen[asked];
    // An option straight above option 1 is another list's, not a question: no prompt to show.
    if option(question).is_some() {
        return None;
    }
    let question = inner(question).to_string();
    // The prompt's own box: the nearest open corner or rule above the options. A closed box
    // higher up is old output. Claude Code's plan prompt draws a second rule between the plan's
    // closing dashes and the question: the prompt began above that one.
    let inside = |i: usize| {
        if !rule(&screen[i]) {
            return false;
        }
        // A rule with an odd number of dashed lines under it is between the dashes, in what the
        // prompt asks about (a plan can hold one): it never starts the prompt. This counts on the
        // plan holding no dashed line of its own; one under such a rule evens the count.
        if screen[i + 1..first].iter().filter(|l| dashes(l)).count() % 2 == 1 {
            return true;
        }
        let above = screen[..i].iter().rev().find(|l| !l.trim().is_empty());
        let below = screen[i + 1..].iter().find(|l| !l.trim().is_empty());
        // With the dashes off screen too, it's the rule with only the question under it: a real
        // top has a header there.
        above.map_or_else(
            || below.is_some_and(|l| inner(l) == question),
            |l| dashes(l),
        )
    };
    let top = (0..first)
        .rfind(|&i| {
            let l = &screen[i];
            l.trim_start().starts_with(['╭', '┌', '╰', '└']) || (rule(l) && !inside(i))
        })
        .filter(|&t| !screen[t].trim_start().starts_with(['╰', '└']));
    // Inside side bars with no top on screen, the box began above it: what it asks about
    // can't all be shown, so no answer is offered from here.
    if top.is_none()
        && screen[..first]
            .iter()
            .rev()
            .find(|l| !l.trim().is_empty())
            .is_some_and(|l| boxed(l))
    {
        return None;
    }
    let window = first.saturating_sub(EXCERPT_LINES - opts.len().min(EXCERPT_LINES));
    // The lines above a short box (an edit's own tool line names its file), and all of a long
    // box however long: an answer must go only to the prompt the person saw.
    let labels: Vec<String> = opts
        .iter()
        .map(|(_, l)| l.replace('\u{2019}', "'").to_lowercase())
        .collect();
    // Any "No" option makes it a refusable request, whatever else it offers.
    let optional = labels.iter().any(|l| DISMISSALS.contains(&l.as_str()))
        && !labels.iter().any(|l| {
            l.strip_prefix("no")
                .is_some_and(|rest| !rest.starts_with(|c: char| c.is_alphabetic()))
        });
    // An offer is only its own box; with no box on screen, only its question line.
    let from = match top {
        Some(t) if optional => t + 1,
        None if optional => asked,
        _ => top.map_or(window, |t| window.min(t + 1)),
    };
    let subject = screen[from..first]
        .iter()
        .map(|l| inner(l).split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|l| !l.is_empty() && !border(l) && !ticking(l))
        .collect::<Vec<_>>()
        .join("\n");
    // The same prompt a second later is still the same one.
    let subject = countdown().replace_all(&subject, "$1…$2").into_owned();
    // The longest line inside the prompt's own box, past its header ("Bash
    // command", "Edit file"), wins: "Do you want to proceed?" asks about every
    // command, but the command's line is on screen only for its prompt. Lines
    // above the box may be old output, so without a box (or with nothing past
    // the header) the question is the anchor. A countdown never is: it has changed by the press.
    let own = top
        .map_or(&screen[first..first], |t| &screen[t + 1..first])
        .iter()
        .map(|l| inner(l))
        .filter(|l| !l.is_empty() && !border(l) && !ticking(l))
        .collect::<Vec<_>>()
        .join("\n");
    let own = countdown().replace_all(&own, "");
    let anchor = own
        .lines()
        .filter(|l| !l.is_empty())
        .skip(1)
        .filter(|l| *l != question)
        .max_by_key(|l| l.chars().count())
        .unwrap_or(&question)
        .to_string();
    // A multi-select question draws a box before its labels: `1. [ ] Red`, ticked `1. [✔] Red`.
    // Option 1 decides, so a differently drawn row further down still can't bring back answers
    // that would only tick a box.
    let multi_select = opts
        .first()
        .is_some_and(|(_, l)| l.starts_with("[ ] ") || l.starts_with("[✔] "));
    let options = if multi_select {
        Vec::new()
    } else {
        opts.into_iter().map(|(_, l)| l).collect()
    };
    Some(Prompt {
        anchor,
        // A frame that scrolls hides part of what it asks about. Any arrow on screen counts: with
        // the frame scrolled, the rule that passes for the top can sit below the arrow.
        topped: top.is_some() && !screen.iter().any(|l| scrolled(l)),
        multi_select,
        optional,
        subject,
        question,
        options,
        excerpt: screen[from..=end].join("\n").trim_matches('\n').to_string(),
    })
}

/// The highlighted option of a menu whose footer says "enter confirm", as Codex's hooks menu does:
/// its number, and its line as it is on screen. None for a menu without that footer, whose options
/// all act on their number.
fn to_confirm(screen: &[String]) -> Option<(usize, String)> {
    let last = screen.iter().rposition(|l| option(l).is_some())?;
    if !screen[last + 1..]
        .iter()
        .any(|l| inner(l).starts_with("enter confirm"))
    {
        return None;
    }
    let row = screen[..=last]
        .iter()
        .rfind(|l| cursor(l) && option(l).is_some())?;
    Some((option(row)?.0, inner(row).to_string()))
}

/// How long a menu may take to show what its keys did, and how often its screen is read meanwhile.
const LEAVES_WITHIN: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 5 });
const LOOK_AGAIN: Duration = Duration::from_millis(200);

/// What [`pick`] did.
#[derive(Debug, PartialEq)]
pub enum Picked {
    Done,
    /// Everything was stopped before the option was picked: at most its row was highlighted.
    Stopped,
    /// The menu asks for Return and is still on screen, so nothing is known to be picked.
    Still,
    /// A key went and the screen couldn't be read since.
    Unseen,
}

/// What the person is told of [`Picked::Still`].
pub const STILL_UP: &str =
    "The question is still on the agent's screen. Try again, or answer it in the agent's terminal.";

/// What the phone is told of [`Picked::Unseen`].
pub const UNSEEN: &str =
    "The answer may have gone through. Check the agent before answering again.";

/// Pick `option` (1-based) of the prompt `is_it` knows, which `screen` shows: `press(expect, key)`
/// presses a key while `expect` is on screen, and `read` reads the screen again.
///
/// Codex's hooks menu ends with "enter confirm": some of its options act on their number, and others
/// only move the highlight there. Return is pressed only once the screen shows that option
/// highlighted, so it never lands on whatever follows an option that acted by itself, and the option
/// counts as picked once the prompt has left the screen.
///
/// Any key that may have gone leaves a line in Yoke's log about `whose` prompt and option it was.
#[allow(clippy::too_many_arguments)]
pub fn pick<E: std::fmt::Display>(
    whose: &str,
    screen: &[String],
    option: usize,
    expect: &str,
    is_it: &dyn Fn(&Prompt) -> bool,
    read: &dyn Fn() -> Result<Vec<String>, E>,
    press: &dyn Fn(&str, &str) -> Result<(), E>,
    running: &dyn Fn() -> bool,
) -> Result<Picked, E> {
    let sent = std::cell::Cell::new(false);
    let press = |expect: &str, key: &str| {
        sent.set(true);
        press(expect, key)
    };
    let picked = press_option(screen, option, expect, is_it, read, &press, running);
    if !sent.get() {
        return picked;
    }
    // A call each, since a copied log shows only words written in the call itself.
    use crate::report;
    match &picked {
        Ok(Picked::Done) => report::record(&format!("yoke: answered {whose}")),
        Ok(Picked::Stopped) => {
            report::record(&format!("yoke: was held back before it answered {whose}"))
        }
        Ok(Picked::Still) => report::record(&format!("yoke: a key left the question up, {whose}")),
        Ok(Picked::Unseen) => report::record(&format!("yoke: may have answered {whose}")),
        Err(e) => {
            let why = crate::secrets::redact(&e.to_string());
            report::record(&format!("yoke: may have answered {whose}: {why}"));
        }
    }
    picked
}

fn press_option<E>(
    screen: &[String],
    option: usize,
    expect: &str,
    is_it: &dyn Fn(&Prompt) -> bool,
    read: &dyn Fn() -> Result<Vec<String>, E>,
    press: &dyn Fn(&str, &str) -> Result<(), E>,
    running: &dyn Fn() -> bool,
) -> Result<Picked, E> {
    if !running() {
        return Ok(Picked::Stopped);
    }
    let Some((mut at, mut row)) = to_confirm(screen) else {
        press(expect, &option.to_string())?;
        return Ok(Picked::Done);
    };
    let up = |lines: &[String]| prompt(lines).is_some_and(|p| is_it(&p));
    let end = Instant::now() + LEAVES_WITHIN;
    // Once a key has gone, a read that fails says nothing about it, so the screen is read again.
    let look = || loop {
        match read() {
            Ok(lines) => return Some(lines),
            Err(_) if Instant::now() < end => std::thread::sleep(LOOK_AGAIN),
            Err(_) => return None,
        }
    };
    // Already highlighted, its number would leave nothing to see: Return alone picks it.
    if at != option {
        press(expect, &option.to_string())?;
    }
    while at != option {
        let Some(lines) = look() else {
            return Ok(Picked::Unseen);
        };
        if !up(&lines) {
            return Ok(Picked::Done);
        }
        if let Some(now) = to_confirm(&lines) {
            (at, row) = now;
        }
        if at != option {
            if Instant::now() >= end {
                return Ok(Picked::Still);
            }
            std::thread::sleep(LOOK_AGAIN);
        }
    }
    if !running() {
        return Ok(Picked::Stopped);
    }
    let row: String = row.chars().take(EXPECT_CHARS).collect();
    // Refused, it may have acted on its number just after it was read: the screen says.
    let refused = press(&row, "Enter").is_err();
    loop {
        let Some(lines) = look() else {
            return Ok(Picked::Unseen);
        };
        if !up(&lines) {
            return Ok(Picked::Done);
        }
        if refused || Instant::now() >= end {
            return Ok(Picked::Still);
        }
        std::thread::sleep(LOOK_AGAIN);
    }
}

/// A stable digest of `parts` (ids are kept on disk and on the phone, so
/// they must not change with the toolchain).
pub(crate) fn hash(parts: &[&str]) -> String {
    let mut h = Sha256::new();
    for p in parts {
        h.update((p.len() as u64).to_le_bytes());
        h.update(p.as_bytes());
    }
    h.finalize()[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// `text`'s lines with keys hidden, a key the terminal wrapped onto the next line included, gluing
/// the text inside the prompt's box so its borders don't split a wrapped key.
fn redact_box(text: &str) -> String {
    let lines: Vec<&str> = text.split('\n').collect();
    crate::secrets::redact_lines_glued(&lines, inner).join("\n")
}

/// The ask for a prompt on `agent`'s screen. Its id covers the screen around
/// the prompt, not just its question: "Do you want to proceed? 1. Yes" asks
/// about a different command each time, and an answer must only ever go to
/// the one the person saw. Its words are the screen's with keys hidden, since the
/// ask goes on to the owner's phone; the id and the press still read the screen as it is.
pub fn prompt_ask(project: &str, agent: &str, p: &Prompt) -> Ask {
    let mut parts = vec![project, agent, p.question.as_str(), p.subject.as_str()];
    parts.extend(p.options.iter().map(String::as_str));
    Ask {
        id: format!("p{}", hash(&parts)),
        project: project.into(),
        kind: Kind::Prompt,
        agent: agent.into(),
        bead: None,
        question: crate::secrets::redact(&p.question),
        subject: redact_box(&p.subject),
        excerpt: redact_box(&p.excerpt),
        options: p
            .options
            .iter()
            .map(|o| crate::secrets::redact(o))
            .collect(),
        multi_select: p.multi_select,
        optional: p.optional,
        route: None,
    }
}

/// The ask for an open `needs-you` or `one-reading` task.
pub fn task_ask(project: &str, bead: &str, title: &str) -> Ask {
    Ask {
        id: format!("t{}", hash(&[project, bead])),
        project: project.into(),
        kind: Kind::Task,
        agent: String::new(),
        bead: Some(bead.into()),
        question: if title.trim().is_empty() {
            bead.into()
        } else {
            title.trim().into()
        },
        subject: String::new(),
        excerpt: String::new(),
        options: Vec::new(),
        multi_select: false,
        optional: false,
        route: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(s: &str) -> Vec<String> {
        s.lines().map(String::from).collect()
    }

    const EDIT: &str = "\
⏺ Update(src/room.rs)
  ⎿  Updated src/room.rs with 2 additions
╭──────────────────────────────────────────╮
│ Edit file                                │
│ Do you want to make this edit to room.rs?│
│ ❯ 1. Yes                                 │
│   2. Yes, and don't ask again this session│
│   3. No, and tell Claude what to do differently (esc)│
╰──────────────────────────────────────────╯";

    #[test]
    fn a_claude_code_permission_prompt_parses_into_its_question_and_options() {
        let p = prompt(&lines(EDIT)).unwrap();
        assert_eq!(p.question, "Do you want to make this edit to room.rs?");
        assert_eq!(
            p.options,
            [
                "Yes",
                "Yes, and don't ask again this session",
                "No, and tell Claude what to do differently (esc)"
            ]
        );
        assert!(p.excerpt.contains("Update(src/room.rs)"));
        // An edit's box holds only its header and question; the question names the file.
        assert_eq!(p.anchor, "Do you want to make this edit to room.rs?");
        let bare = prompt(&lines("Proceed?\n❯ 1. Yes\n  2. No")).unwrap();
        assert_eq!(bare.anchor, "Proceed?");
    }

    #[test]
    fn the_anchor_is_the_longest_line_in_the_prompts_own_box() {
        let s = "\
⏺ A very long line of earlier output that is still on screen above the prompt box
╭──────────────────────────────╮
│ Bash command                 │
│                              │
│   git push origin main       │
│   Push the branch            │
│ Do you want to proceed?      │
│ ❯ 1. Yes                     │
│   2. No                      │
╰──────────────────────────────╯";
        assert_eq!(prompt(&lines(s)).unwrap().anchor, "git push origin main");
        // A closed box above a prompt drawn without one is old output, not the prompt's.
        let old = "\
╭────────────────────────────────────────────╮
│ Bash command                               │
│   a long command that ran a while ago here │
╰────────────────────────────────────────────╯
Proceed with the deploy?
❯ 1. Yes
  2. No";
        assert_eq!(
            prompt(&lines(old)).unwrap().anchor,
            "Proceed with the deploy?"
        );
        // A closed box, then the prompt's own open one: the new box's command.
        let again = old.replace("Proceed with the deploy?\n❯ 1. Yes\n  2. No", s);
        assert_eq!(
            prompt(&lines(&again)).unwrap().anchor,
            "git push origin main"
        );
    }

    /// A Bash prompt for `command` with Claude Code's countdown at `left`, wrapped or not.
    fn counting(command: &str, left: &str, wrapped: bool) -> Vec<String> {
        let gap = if wrapped { "\n " } else { " " };
        lines(&format!(
            "────────────────────\n Bash command\n\n   {command}\n   Tidy up\n\n \
             ⚠ Claude Code will automatically block this request in{gap}{left}, to avoid holding \
             up{gap}an unattended session\n\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No"
        ))
    }

    #[test]
    fn a_countdown_in_a_prompt_doesnt_make_it_another_prompt() {
        for wrapped in [false, true] {
            let read = |command: &str, left: &str| {
                let p = prompt(&counting(command, left, wrapped)).unwrap();
                assert_eq!(
                    p.anchor, command,
                    "what a press waits for must still be there"
                );
                (prompt_ask("p", "cook", &p), p.subject)
            };
            let (first, subject) = read("rm notes.txt", "1:58");
            assert!(subject.contains("automatically block"), "{subject}");
            for left in ["1:57", "0:02", "58s"] {
                assert_eq!(read("rm notes.txt", left).0.id, first.id, "{left}");
            }
            assert_ne!(read("rm other.txt", "1:58").0.id, first.id);
        }
    }

    #[test]
    fn a_command_that_quotes_the_countdown_keeps_its_own_words() {
        let id = |left: &str| {
            let quoted = format!(
                "echo ⚠ Claude Code will automatically block this request in {left}, to avoid \
                 holding up an unattended session"
            );
            let p = prompt(&counting(&quoted, "1:58", false)).unwrap();
            assert_eq!(p.anchor, quoted);
            prompt_ask("p", "cook", &p).id
        };
        assert_ne!(id("1:58"), id("1:57"));
    }

    /// A Bash prompt whose command, `first`, is followed by more lines than the old window kept.
    fn long_box(first: &str, open: &str, side: &str) -> Vec<String> {
        let mut s = vec![
            open.to_string(),
            format!("{side} Bash command"),
            format!("{side}   {first}"),
        ];
        for i in 0..13 {
            s.push(format!(
                "{side}   && step {i} of the same long command, wrapped"
            ));
        }
        s.extend([
            format!("{side} Do you want to proceed?"),
            format!("{side} ❯ 1. Yes"),
            format!("{side}   2. No"),
        ]);
        s
    }

    #[test]
    fn the_whole_box_is_the_subject_however_long_the_command() {
        for (open, side) in [
            ("╭────────────────────╮", "│"),
            ("────────────────────", ""),
        ] {
            let a = prompt(&long_box("rm -rf ~/work", open, side)).unwrap();
            let b = prompt(&long_box("cd ~/work/yoke", open, side)).unwrap();
            assert!(a.subject.contains("rm -rf ~/work"), "{open}: {}", a.subject);
            assert!(a.subject.starts_with("Bash command"), "{open}");
            assert!(a.excerpt.contains("rm -rf ~/work"), "{open}");
            assert_ne!(
                prompt_ask("p", "cook", &a).id,
                prompt_ask("p", "cook", &b).id,
                "{open}: an answer to one command must not go to the other"
            );
        }
    }

    /// Claude Code's optional "Teach auto mode" offer under the agent's last reply, as the
    /// waiting-on-you card of 2026-12-20 showed it (reply, title, description, three options).
    const TEACH_AUTO_MODE: &str = "\
⏺ Lark was at 79% context, so I swapped in a fresh Lark for the task it had
  just claimed.

────────────────────────────────────────────────────────────────────────────────
 Teach auto mode about your environment?

 Auto mode works better when it knows your environment. Takes about a minute.

 ❯ 1. Yes
   2. Not now
   3. Don't show again";

    #[test]
    fn an_optional_offer_is_marked_and_keeps_the_reply_out() {
        let p = prompt(&lines(TEACH_AUTO_MODE)).unwrap();
        assert!(p.optional);
        assert_eq!(
            p.subject,
            "Teach auto mode about your environment?\nAuto mode works better when it knows your environment. Takes about a minute."
        );
        assert!(!p.excerpt.contains("Lark"), "{}", p.excerpt);
        assert!(prompt_ask("p", "sous", &p).optional);
        // Typographic apostrophe too.
        let curly = TEACH_AUTO_MODE.replace("Don't", "Don\u{2019}t");
        assert!(prompt(&lines(&curly)).unwrap().optional);
    }

    #[test]
    fn a_permission_prompt_is_not_optional() {
        let p = prompt(&lines(EDIT)).unwrap();
        assert!(!p.optional);
        assert!(!prompt_ask("p", "cook", &p).optional);
        // "don't ask again" inside a Yes is a permission, not a way out of an offer.
        let bare = prompt(&lines("Proceed?\n❯ 1. Yes, and don't show again\n  2. No")).unwrap();
        assert!(!bare.optional);
    }

    #[test]
    fn a_request_with_a_no_is_never_optional_even_with_a_not_now() {
        // "Not now" itself isn't a refusal, nor a word that only starts with "no".
        let s = format!(
            "{}\n Teach auto mode?\n ❯ 1. Yes\n   2. Nothing more\n   3. Not now",
            "─".repeat(40)
        );
        assert!(prompt(&lines(&s)).unwrap().optional);
        for no in [
            "No",
            "No, and tell Claude what to do differently (esc)",
            "No (esc)",
            "No.",
            "No: skip it",
        ] {
            let s = format!(
                "{}\n Run the deploy?\n ❯ 1. Yes\n   2. Not now\n   3. {no}",
                "─".repeat(40)
            );
            assert!(!prompt(&lines(&s)).unwrap().optional, "{no}");
        }
    }

    #[test]
    fn an_offer_with_no_box_on_screen_keeps_only_its_question() {
        let s = TEACH_AUTO_MODE.replace(&"─".repeat(80), "");
        let p = prompt(&lines(&s)).unwrap();
        assert!(p.optional);
        assert_eq!(
            p.subject,
            "Auto mode works better when it knows your environment. Takes about a minute."
        );
        assert!(!p.excerpt.contains("Lark"), "{}", p.excerpt);
    }

    #[test]
    fn a_key_the_terminal_wrapped_inside_the_box_is_hidden_from_the_card() {
        // Built here so no raw text matches a provider's key pattern.
        let (head, tail) = (format!("sk{}ant", '-'), "-api03-Q7xZ9kLm");
        let screen = lines(&format!(
            "\
⏺ Bash(curl)
╭──────────────────────────────────────────╮
│ Bash command                             │
│   curl -H 'x-api-key: {head}            │
│   {tail}' https://api.example.com │
│ Do you want to proceed?                  │
│ ❯ 1. Yes                                 │
│   2. No                                  │
╰──────────────────────────────────────────╯"
        ));
        let p = prompt(&screen).unwrap();
        let ask = prompt_ask("p", "cook", &p);
        for (field, text) in [("excerpt", &ask.excerpt), ("subject", &ask.subject)] {
            assert!(!text.contains(&head), "{field}: {text}");
            assert!(!text.contains("Q7xZ9kLm"), "{field}: {text}");
            assert!(text.contains("[REDACTED SECRET]"), "{field}: {text}");
            assert!(text.contains("https://api.example.com"), "{field}: {text}");
        }
        // Only the card is hidden: the press still checks the screen as it is.
        assert_eq!(p.anchor, format!("{tail}' https://api.example.com"));
    }

    #[test]
    fn a_box_whose_top_is_off_screen_offers_no_answer() {
        let s = long_box("rm -rf ~/work", "╭────────────────────╮", "│");
        assert_eq!(prompt(&s[2..]), None);
    }

    /// Claude Code 2.1.347's Bash prompt, captured 110 columns wide, for a command ending `end`.
    fn claude_bash(end: &str) -> Vec<String> {
        let (rule, dashes) = ("─".repeat(110), "╌".repeat(110));
        lines(&format!(
            "{rule}
 Bash command
 Print 70 part labels and write them to never-run.txt

{dashes}
 │ printf '%s '  'part 1' 'part 2' 'part 3' 'part 4' 'part 5' 'part 6' 'part 7' 'part 8' 'part 9' 'part 10'
 │  'part 11' 'part 12' 'part 13' 'part 14' 'part 15' 'part 16' 'part 17' 'part 18' 'part 19' 'part 20' 'part
 │  21' 'part 22' 'part 23' 'part 24' 'part 25' 'part 26' 'part 27' 'part 28' 'part 29' 'part 30' 'part 31'
 │  'part 32' 'part 33' 'part 34' 'part 35' 'part 36' 'part 37' 'part 38' 'part 39' 'part 40' 'part 41' 'part
 │  42' 'part 43' 'part 44' 'part 45' 'part 46' 'part 47' 'part 48' 'part 49' 'part 50' 'part 51' 'part 52'
 │  'part 53' 'part 54' 'part 55' 'part 56' 'part 57' 'part 58' 'part 59' 'part 60' 'part 61' 'part 62' 'part
 │  63' 'part 64' 'part 65' 'part 66' 'part 67' 'part 68' 'part 69' 'part 70' | {end}
{dashes}
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and always allow access to /work/yoke from this project
   3. Yes, and switch to auto mode · auto mode handles these prompts for you
   4. No

 tab to amend · ctrl+x r to report unwanted prompt · esc to cancel"
        ))
    }

    #[test]
    fn a_claude_prompt_whose_top_rule_is_off_screen_shows_without_options() {
        let whole = claude_bash("tee never-run.txt");
        let claude = || Some("claude".to_string());
        let p = prompt(&whole).unwrap().answerable(claude);
        assert_eq!(p.options.len(), 4);
        assert!(p.subject.contains("'part 1'"), "{}", p.subject);
        // On a short screen the rule and the first lines are gone.
        let cut = prompt(&whole[8..]).unwrap();
        assert!(!cut.subject.contains("'part 1'"));
        for backend in [claude(), None, Some("new-harness".into())] {
            let p = cut.clone().answerable(|| backend.clone());
            assert!(p.options.is_empty(), "{backend:?}");
            assert_eq!(p.question, "Do you want to proceed?");
            assert!(p.subject.contains("tee never-run.txt"), "{}", p.subject);
        }
    }

    #[test]
    fn a_claude_prompt_is_anchored_on_its_command_not_a_dashed_line() {
        let p = prompt(&claude_bash("tee never-run.txt")).unwrap();
        assert!(p.anchor.contains("'part "), "{}", p.anchor);
        assert!(!p.subject.contains('╌'), "{}", p.subject);
    }

    #[test]
    fn a_plan_whose_start_is_off_screen_shows_without_options() {
        // Claude Code 2.1.347's plan prompt, captured 110 columns wide, with a longer plan.
        let (rule, dashes) = ("─".repeat(110), "╌".repeat(110));
        let steps: String = (1..=12).map(|i| format!(" {i}) step {i}\n")).collect();
        let whole = lines(&format!(
            "{rule}
 Ready to code?

 Here is Claude's plan:
{dashes}
 Plan

{steps}{dashes}

{rule}
 Would you like to proceed?

 ❯ 1. Yes, and use auto mode
   2. Yes, manually approve edits
   3. Tell Claude what to change
      shift+tab to approve with this feedback"
        ));
        let claude = || Some("claude".to_string());
        let p = prompt(&whole).unwrap().answerable(claude);
        assert_eq!(p.options.len(), 3);
        assert!(p.subject.contains("1) step 1\n"), "{}", p.subject);
        // Cut inside the plan, at its closing dashes, below them, and at the second rule.
        let second = whole.iter().rposition(|l| super::rule(l)).unwrap();
        for from in [9, second - 2, second - 1, second, second + 1] {
            let cut = prompt(&whole[from..]).unwrap().answerable(claude);
            assert!(cut.options.is_empty(), "cut at {from}");
            assert_eq!(cut.question, "Would you like to proceed?");
        }
    }

    #[test]
    fn a_rule_inside_a_plan_is_not_the_prompts_top() {
        // Claude Code 2.1.347's plan prompt, captured 110 columns wide, for a plan that holds a
        // line of 40 ─. With CLAUDE_CODE_NO_FLICKER set its top is ▔, otherwise ─: either top,
        // whole on screen, keeps its options.
        let plan = |top: &str| {
            let (dashes, rule) = (
                format!("  {}", "╌".repeat(106)),
                format!("  {}", "─".repeat(106)),
            );
            let steps: String = (1..=12).map(|i| format!("   {i}. step {i}\n")).collect();
            lines(&format!(
                "{top}
   Ready to code?
   Here is Claude's plan:

{dashes}
   Plan: add hello.txt

   Context

   The project needs a simple hello.txt file at the repo root.
   It is a small, self-contained addition with no code impact.
   {body}
   Steps

{steps}{dashes}

{rule}
   Would you like to proceed?

   ❯ 1. Yes, and use auto mode
     2. Yes, manually approve edits
     3. Tell Claude what to change
        shift+tab to approve with this feedback",
                body = "─".repeat(40),
            ))
        };
        let claude = || Some("claude".to_string());
        let tops = [plan(&"─".repeat(110)), plan(&"▔".repeat(110))];
        for whole in &tops {
            assert_eq!(prompt(whole).unwrap().answerable(claude).options.len(), 3);
        }
        for whole in tops {
            // Every cut from just under the top down to the second rule (the question and its
            // options stay on screen): whatever is left of the plan, above its own rule or below
            // it, can't be answered from here.
            let second = whole.iter().rposition(|l| super::rule(l)).unwrap();
            for from in 1..=second {
                let cut = prompt(&whole[from..]).unwrap().answerable(claude);
                assert!(cut.options.is_empty(), "cut at {from}");
                assert_eq!(cut.question, "Would you like to proceed?");
            }
        }
    }

    #[test]
    fn a_plan_scrolled_inside_its_frame_shows_without_options() {
        // Claude Code 2.1.347 with CLAUDE_CODE_NO_FLICKER, 110 columns by 34 rows: the plan
        // scrolls inside its own frame and an arrow marks the lines it hides, so the ▔ top is on
        // screen while the end of the plan isn't.
        let (top, dashes, rule) = (
            "▔".repeat(110),
            format!("  {}", "╌".repeat(106)),
            format!("  {}", "─".repeat(106)),
        );
        let steps: String = (1..=8).map(|i| format!("   {i}. step {i}\n")).collect();
        let screen = |head: &str, tail: &str| {
            lines(&format!(
                "{top}
   Ready to code?
   Here is Claude's plan:

{head}{steps}   9. Check that the file exists.{tail}
{rule}
   Would you like to proceed?

   ❯ 1. Yes, and use auto mode
     2. Yes, manually approve edits
     3. Tell Claude what to change
        shift+tab to approve with this feedback"
            ))
        };
        let claude = || Some("claude".to_string());
        let down = format!("{}↓", " ".repeat(76));
        let start = format!("{dashes}\n   Plan: add hello.txt\n\n   Steps\n\n");
        let end = format!("\n{dashes}\n");
        // As captured: the plan's start in its frame and its end below it. Then scrolled into
        // the middle of a longer plan, and to its end, with only the count above.
        for (head, tail) in [
            (start.as_str(), down.as_str()),
            ("   ↑ 4 more lines\n", down.as_str()),
            ("   ↑ 4 more lines\n", end.as_str()),
        ] {
            let p = prompt(&screen(head, tail)).unwrap().answerable(claude);
            assert!(p.options.is_empty(), "{head}{tail}");
            assert_eq!(p.question, "Would you like to proceed?");
        }
    }

    #[test]
    fn scroll_arrows_are_the_frames_own() {
        for line in [
            "   9. Check it.          ↓",
            "   ↑ 3 more lines",
            " ↓ 1 more line",
            "↑",
        ] {
            assert!(super::scrolled(line), "{line}");
        }
        for line in [
            "   Latency ↓ by half",
            "   ↑ 1.2k tokens",
            "↑/↓ to navigate",
            "   step 2",
        ] {
            assert!(!super::scrolled(line), "{line}");
        }
    }

    #[test]
    fn a_codex_prompt_has_no_rule_and_keeps_its_options() {
        let codex = lines(
            "  Would you like to run the following command?\n\n  $ git push origin main\n\n› 1. Yes, proceed (y)\n  2. No, and tell Codex what to do differently (esc)",
        );
        let p = prompt(&codex).unwrap();
        assert!(!p.topped);
        let p = p.answerable(|| Some("codex".into()));
        assert_eq!(p.options.len(), 2);
    }

    /// Claude Code 2.1.348's Write prompt, captured `width` columns wide: option 2 wraps.
    fn claude_write(width: usize) -> Vec<String> {
        let (rule, dashes) = ("─".repeat(width), "╌".repeat(width));
        let options = if width == 110 {
            "   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session
      (shift+tab)"
        } else {
            "   2. Yes, and switch to accept edits (auto-approve file edits and
      common file commands) for this session (shift+tab)"
        };
        lines(&format!(
            "{rule}
 Create file
 never-written.txt

{dashes}
  1 hello
{dashes}

 Do you want to create never-written.txt?
 ❯ 1. Yes
{options}
   3. No

 tab to amend · ctrl+x r to report unwanted prompt · esc to cancel"
        ))
    }

    #[test]
    fn a_claude_option_that_wraps_keeps_the_prompt_and_its_whole_label() {
        let wrapped = "Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)";
        for width in [110, 72] {
            let p = prompt(&claude_write(width))
                .unwrap()
                .answerable(|| Some("claude".into()));
            assert_eq!(p.question, "Do you want to create never-written.txt?");
            assert_eq!(p.options, ["Yes", wrapped, "No"], "{width}");
            assert!(p.excerpt.ends_with("   3. No"), "{}", p.excerpt);
        }
    }

    #[test]
    fn ask_user_question_options_keep_their_descriptions() {
        // Claude Code 2.1.348's AskUserQuestion, captured 110 columns wide.
        let screen = lines(&format!(
            "{}
  Ask · Colour

  Which colour do you prefer?
  ❯ 1. Red
       A bold, warm colour that signals energy and urgency.
    2. Blue
       A calm, cool colour that suggests trust and stability.
    3. Green
       A fresh, natural colour that is often linked with growth and balance.
    4. Type something else

  ↑/↓ to navigate · enter to select · esc to cancel",
            "─".repeat(110)
        ));
        let p = prompt(&screen).unwrap();
        assert_eq!(p.question, "Which colour do you prefer?");
        assert_eq!(
            p.options,
            [
                "Red A bold, warm colour that signals energy and urgency.",
                "Blue A calm, cool colour that suggests trust and stability.",
                "Green A fresh, natural colour that is often linked with growth and balance.",
                "Type something else",
            ]
        );
    }

    /// Claude Code 2.1.348's multi-select AskUserQuestion, captured `width` columns wide.
    fn claude_multi_select(width: usize) -> Vec<String> {
        let green = if width < 80 {
            "growth and\n           balance."
        } else {
            "growth and balance."
        };
        lines(&format!(
            "{}
  Ask · Colours

  Which colours do you like?
  ❯ 1. [ ] Red
           A bold, warm colour associated with energy and passion.
    2. [ ] Green
           A natural, calming colour associated with {green}
    3. [ ] Blue
           A cool, steady colour associated with calm and trust.
    4. [ ] Type something else
       Submit

  ↑/↓ to navigate · space to toggle · esc to cancel",
            "─".repeat(width)
        ))
    }

    #[test]
    fn a_multi_select_question_offers_no_one_click_answers() {
        // Pressing a number only ticks a box; nothing submits the answer.
        for width in [110, 72] {
            let p = prompt(&claude_multi_select(width)).unwrap();
            assert_eq!(p.question, "Which colours do you like?", "{width}");
            assert!(p.options.is_empty(), "{width}: {:?}", p.options);
            assert!(p.multi_select, "{width}");
            let ask = prompt_ask("p", "sous", &p);
            assert!(ask.options.is_empty() && ask.multi_select);
        }
        // Pressing 2 ticks Green (captured), and the question stays the same ask.
        let ticked: Vec<String> = claude_multi_select(110)
            .into_iter()
            .map(|l| l.replace("2. [ ] Green", "2. [✔] Green"))
            .collect();
        let t = prompt(&ticked).unwrap();
        assert!(t.multi_select && t.options.is_empty());
        let unticked = prompt(&claude_multi_select(110)).unwrap();
        assert_eq!(
            prompt_ask("p", "sous", &t).id,
            prompt_ask("p", "sous", &unticked).id
        );
        // A Submit row drawn as a numbered option of its own doesn't make it a plain choice.
        let numbered: Vec<String> = claude_multi_select(110)
            .into_iter()
            .map(|l| l.replace("       Submit", "    5. Submit"))
            .collect();
        assert!(numbered.iter().any(|l| l.contains("    5. Submit")));
        let n = prompt(&numbered).unwrap();
        assert!(n.multi_select && n.options.is_empty());
        // Options that merely start with a bracketed letter are an ordinary choice.
        for single in [
            "Pick one?\n❯ 1. Red\n  2. Blue",
            "Go?\n❯ 1. [y] Yes\n  2. [n] No",
        ] {
            let single = prompt(&lines(single)).unwrap();
            assert_eq!(single.options.len(), 2);
            assert!(!single.multi_select && !prompt_ask("p", "sous", &single).multi_select);
        }
    }

    #[test]
    fn a_wrapped_prompt_cut_off_at_the_top_still_offers_nothing() {
        let whole = claude_write(72);
        let question = whole
            .iter()
            .position(|l| l.contains("Do you want"))
            .unwrap();
        let cut = prompt(&whole[question..]).unwrap();
        assert_eq!(cut.options.len(), 3);
        assert!(cut.answerable(|| Some("claude".into())).options.is_empty());
    }

    #[test]
    fn lines_under_the_question_dont_join_an_older_numbered_list() {
        // Old output's numbered list above a prompt, with text between that isn't indented
        // under its labels: the list stays out of the prompt.
        let screen = lines(
            " 1. Read the spec\n 2. Write tests\n Do you want to proceed?\n ❯ 1. Yes\n   2. No",
        );
        let p = prompt(&screen).unwrap();
        assert_eq!(p.options, ["Yes", "No"]);
        assert_eq!(p.question, "Do you want to proceed?");
    }

    #[test]
    fn a_question_indented_under_an_older_list_keeps_the_prompt() {
        let screen = lines(
            " 1. Read the spec\n 2. Write tests\n     Do you want to proceed?\n ❯ 1. Yes\n   2. No",
        );
        let p = prompt(&screen).unwrap();
        assert_eq!(p.options, ["Yes", "No"]);
        assert_eq!(p.question, "Do you want to proceed?");
    }

    #[test]
    fn two_lists_with_no_question_between_are_not_a_prompt() {
        let screen = lines(" 1. Read the spec\n 2. Write tests\n ❯ 1. Yes\n   2. No");
        assert_eq!(prompt(&screen), None);
    }

    #[test]
    fn a_plain_numbered_list_is_not_a_prompt() {
        let list = "Plan:\n1. Read the spec\n2. Write tests\n3. Ship";
        assert_eq!(prompt(&lines(list)), None, "no cursor");
        let gap = "Pick one\n❯ 1. Yes\n  3. No";
        assert_eq!(prompt(&lines(gap)), None, "options must run 1, 2, 3");
        let one = "Continue?\n❯ 1. Yes";
        assert_eq!(prompt(&lines(one)), None, "one option is no choice");
        assert_eq!(prompt(&lines("❯ 1. Yes\n  2. No")), None, "no question");
    }

    #[test]
    fn the_last_choice_on_screen_is_the_one_asked() {
        let s = format!("Old?\n❯ 1. A\n  2. B\nsome output\n{EDIT}");
        assert_eq!(prompt(&lines(&s)).unwrap().options.len(), 3);
    }

    #[test]
    fn an_ask_keeps_its_id_while_the_same_prompt_is_up() {
        let p = prompt(&lines(EDIT)).unwrap();
        let a = prompt_ask("P", "eng1", &p);
        assert_eq!(a.id, prompt_ask("P", "eng1", &p).id);
        assert_ne!(a.id, prompt_ask("P", "eng2", &p).id);
        assert_ne!(a.id, task_ask("P", "eng1", "x").id);
        assert_eq!(
            task_ask("P", "yoke-1", "Log in to Apple").question,
            "Log in to Apple"
        );
    }

    #[test]
    fn the_same_question_about_another_command_is_another_ask() {
        let a = prompt(&lines(EDIT)).unwrap();
        let b = prompt(&lines(
            &EDIT.replace("Update(src/room.rs)", "Bash(rm -rf ~)"),
        ))
        .unwrap();
        assert_eq!((&a.question, &a.options), (&b.question, &b.options));
        assert_ne!(
            prompt_ask("P", "eng1", &a).id,
            prompt_ask("P", "eng1", &b).id
        );
    }

    #[test]
    fn moving_the_cursor_or_a_ticking_line_keeps_the_ask() {
        let a = prompt(&lines(EDIT)).unwrap();
        let moved = EDIT
            .replace("│ ❯ 1. Yes ", "│   1. Yes ")
            .replace("│   2. Yes, and", "│ ❯ 2. Yes, and");
        let ticking = format!("✻ Waiting… (12s · esc to interrupt)\n{EDIT}");
        let ticked = format!("✻ Waiting… (13s · esc to interrupt)\n{EDIT}");
        let id = |s: &str| prompt_ask("P", "eng1", &prompt(&lines(s)).unwrap()).id;
        assert_eq!(prompt_ask("P", "eng1", &a).id, id(&moved));
        assert_eq!(id(&ticking), id(&ticked));
    }

    #[test]
    fn any_agents_status_line_and_every_spinner_frame_keep_the_ask() {
        let id = |line: &str| {
            let s = format!("{line}\n{EDIT}");
            prompt_ask("P", "eng1", &prompt(&lines(&s)).unwrap()).id
        };
        let plain = prompt_ask("P", "eng1", &prompt(&lines(EDIT)).unwrap()).id;
        for line in [
            "✻ Thinking… (12s · esc to interrupt)",
            "· Thinking… (13s · ↓ 1.2k tokens · esc to interrupt)",
            "* Thinking…",
            "· Thinking…",
            "⠋ Working…",
            "Working (3s • esc to interrupt)",
            "… (esc to cancel, 5s)",
        ] {
            assert_eq!(id(line), plain, "{line}");
        }
        assert_ne!(id("$ sleep 30s"), id("$ sleep 60s"));
        assert_ne!(id("$ grep \"desc to\" x"), id("$ grep \"desc to\" y"));
        assert_ne!(id("$ grep 'esc to' x"), id("$ grep 'esc to' y"));
        assert_ne!(
            id("Add a field (desc to struct)"),
            id("Add a field (desc to enum)")
        );
        assert_ne!(
            id("* Update the handler to cover…"),
            id("* Delete the handler to cover…")
        );
        assert_ne!(id("· Remaining steps…"), id("· Remaining tasks…"));
    }

    #[test]
    fn prompts_about_different_things_are_different_asks() {
        let id = |s: &str| prompt_ask("P", "eng1", &prompt(&lines(s)).unwrap()).id;
        let base = id(EDIT);
        let bullets = |b: &str| format!("Plan:\n* {b}\n· then ship\n{EDIT}");
        assert_ne!(
            id(&bullets("rewrite the relay")),
            id(&bullets("delete the relay"))
        );
        assert_ne!(
            base,
            id(&EDIT.replace("2. Yes, and don't ask", "2. Yes, and never ask"))
        );
        assert_ne!(base, id(&EDIT.replace("room.rs", "seal.rs")));
    }

    #[test]
    fn ids_are_fixed_digests() {
        assert_eq!(
            task_ask("P", "yoke-1", "").id,
            format!("t{}", hash(&["P", "yoke-1"]))
        );
        assert_eq!(hash(&["P", "yoke-1"]), "65c26d1d983d84f7");
        assert_ne!(hash(&["ab", "c"]), hash(&["a", "bc"]));
    }

    #[test]
    fn every_key_that_may_have_gone_is_logged_with_what_came_of_it() {
        let menu = |at: usize| {
            let row = |n: usize, l: &str| format!("{} {n}. {l}", if n == at { "›" } else { " " });
            let lines = ["Trust them?".into(), row(1, "Review"), row(2, "Trust")];
            [&lines[..], &["".into(), "enter confirm".into()]].concat()
        };
        // What the screen shows after each key, by its number.
        let run = |name: &str, after: [Result<Vec<String>, String>; 2], stop: bool, press: bool| {
            let keys = std::cell::Cell::new(0);
            let whose = format!("{name}'s prompt in Loggy: 2. Trust");
            let picked = pick(
                &whose,
                &menu(1),
                2,
                "Trust them?",
                &|_| true,
                &|| after[keys.get() - 1].clone(),
                &|_, _| {
                    keys.set(keys.get() + 1);
                    press.then_some(()).ok_or_else(|| "press broke".to_string())
                },
                &|| !stop || (keys.get() == 0 && name != "never"),
            );
            let lines = crate::report::recent_lines();
            let said = lines.iter().filter(|l| l.contains(&whose)).cloned();
            (picked, said.collect::<Vec<String>>())
        };
        let gone = || Ok(vec!["Ask Codex".to_string()]);
        let cut = || Err("no peek".to_string());
        for (name, after, stop, press, picked, said) in [
            (
                "done",
                [Ok(menu(2)), gone()],
                false,
                true,
                Ok(Picked::Done),
                "yoke: answered ",
            ),
            (
                "halted",
                [Ok(menu(2)), gone()],
                true,
                true,
                Ok(Picked::Stopped),
                "yoke: was held back before it answered ",
            ),
            (
                "stuck",
                [Ok(menu(2)), Ok(menu(2))],
                false,
                true,
                Ok(Picked::Still),
                "yoke: a key left the question up, ",
            ),
            (
                "blind",
                [cut(), cut()],
                false,
                true,
                Ok(Picked::Unseen),
                "yoke: may have answered ",
            ),
            (
                "broken",
                [cut(), cut()],
                false,
                false,
                Err("press broke".to_string()),
                "yoke: may have answered ",
            ),
        ] {
            let (got, lines) = run(name, after, stop, press);
            assert_eq!(got, picked, "{name}");
            assert_eq!(lines.len(), 1, "{name}: {lines:?}");
            assert!(lines[0].contains(said), "{name}: {lines:?}");
            // A copied log hides whose it was, and keeps what came of it.
            let copied = crate::log_copy::clean(&lines);
            assert!(copied.contains(said.trim_end()), "{copied}");
            assert!(!copied.contains("Loggy"), "{copied}");
        }
        let (got, lines) = run("never", [cut(), cut()], true, true);
        assert_eq!((got, lines), (Ok(Picked::Stopped), Vec::new()));
    }
}
