//! What is waiting on the person, found on the host: an agent stopped at a
//! numbered choice on its screen (a permission prompt, a picker), and a task
//! labelled `needs-you` on a project's board. The phone shows each as an ask
//! and answers it in one tap; the host checks the ask is still there first.

use serde::Serialize;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};

/// The board label for a task only the project's person can move forward.
pub const NEEDS_YOU: &str = "needs-you";
/// Lines of the agent's screen sent with a prompt, so the phone shows what it is about.
const EXCERPT_LINES: usize = 12;
const MAX_OPTIONS: usize = 9;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    /// A choice on an agent's screen; answered by pressing the option's number.
    Prompt,
    /// A `needs-you` task; answered with a comment the Concierge passes on.
    Task,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Ask {
    pub id: String,
    pub project: String,
    pub kind: Kind,
    /// The cook whose screen shows the prompt.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// The `needs-you` task.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bead: Option<String>,
    pub question: String,
    /// The screen around a prompt, verbatim.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub excerpt: String,
    /// A prompt's options, in order; option `i` is answered with key `i + 1`.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<String>,
}

/// A numbered choice on a screen: the question above it and each option's
/// label (which is also what must still be on screen to press it).
#[derive(Debug, Clone, PartialEq)]
pub struct Prompt {
    pub question: String,
    pub options: Vec<String>,
    pub excerpt: String,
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

/// The last numbered choice on the screen, if its options run 1, 2, 3… with
/// a cursor on one of them and a question above. Anything else is not a prompt.
pub fn prompt(screen: &[String]) -> Option<Prompt> {
    let last = screen.iter().rposition(|l| option(l).is_some())?;
    let mut first = last;
    while first > 0 && option(&screen[first - 1]).is_some() {
        first -= 1;
    }
    let block = &screen[first..=last];
    let opts: Vec<(usize, String)> = block.iter().filter_map(|l| option(l)).collect();
    if opts.len() < 2 || opts.iter().enumerate().any(|(i, (n, _))| *n != i + 1) {
        return None;
    }
    if !block.iter().any(|l| cursor(l)) {
        return None;
    }
    let question = screen[..first]
        .iter()
        .rev()
        .map(|l| inner(l))
        .find(|l| !l.is_empty() && !l.chars().all(|c| "─━═-_ ╭╮╰╯".contains(c)))?
        .to_string();
    let from = first.saturating_sub(EXCERPT_LINES - opts.len().min(EXCERPT_LINES));
    Some(Prompt {
        question,
        options: opts.into_iter().map(|(_, l)| l).collect(),
        excerpt: screen[from..=last]
            .join("\n")
            .trim_matches('\n')
            .to_string(),
    })
}

fn hash(parts: &[&str]) -> String {
    let mut h = DefaultHasher::new();
    parts.hash(&mut h);
    format!("{:016x}", h.finish())
}

/// The ask for a prompt on `agent`'s screen. Its id stays the same while the
/// same question and options are up, so seeing it again is not a new ask.
pub fn prompt_ask(project: &str, agent: &str, p: &Prompt) -> Ask {
    let mut parts = vec![project, agent, p.question.as_str()];
    parts.extend(p.options.iter().map(String::as_str));
    Ask {
        id: format!("p{}", hash(&parts)),
        project: project.into(),
        kind: Kind::Prompt,
        agent: Some(agent.into()),
        bead: None,
        question: p.question.clone(),
        excerpt: p.excerpt.clone(),
        options: p.options.clone(),
    }
}

/// The ask for an open `needs-you` task.
pub fn task_ask(project: &str, bead: &str, title: &str) -> Ask {
    Ask {
        id: format!("t{}", hash(&[project, bead])),
        project: project.into(),
        kind: Kind::Task,
        agent: None,
        bead: Some(bead.into()),
        question: if title.trim().is_empty() {
            bead.into()
        } else {
            title.trim().into()
        },
        excerpt: String::new(),
        options: Vec::new(),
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
}
