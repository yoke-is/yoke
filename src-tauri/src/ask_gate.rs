//! At YOLO an agent's ask says which of five things only a person can give. An outbox post that
//! asks and names none of them isn't posted: its sender hears to decide instead.
use crate::{
    addressed::Names,
    bridge::KitchenBridge,
    presence::{asks_an_agent, has_marker, prose, NEEDS_ANSWER_MARKER},
};
use regex::Regex;
use std::sync::LazyLock;

/// How an ask names its reason, on a line of its own that the person reads too.
static WHY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?im)^[ \t>*_-]*why only you:[ \t*_]*(\S.*)$").expect("reason line")
});
static REASON: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\bvery[ -]high[ -]risk\b|\bspend(?:s|ing)? (?:\w+ )?money\b|\bacting as (?:you\b|them\b|[^.\n]{1,40} with\b)|\b(?:sign-?in|log-?in|password)\b|\bdevices? in (?:your|their) hands?\b",
    )
    .expect("reasons")
});

/// What the sender of a refused ask is told.
pub(crate) const REFUSED: &str = "Not posted, and shown to no one: Autonomy is YOLO, and this asks a person without naming why only they can answer. Decide it, do it, and say what you chose. If it needs one of these five, post it again under another file name, ending with a line that names it, such as \"Why only you: spending money.\": Very high risk; spending money; acting as you with people outside the project; a sign-in or password; a device in your hands.";

/// Whether `text` asks a person and names none of the five.
fn unreasoned(text: &str) -> bool {
    has_marker(text, NEEDS_ANSWER_MARKER)
        && !WHY
            .captures_iter(&prose(text))
            .any(|why| REASON.is_match(&why[1]))
}

/// Whether the outbox post `text` in `project`'s thread is refused. A question to another agent is
/// no person's, and settings that can't be read refuse nothing.
pub(crate) fn refuses(bridge: &KitchenBridge, project: &str, text: &str) -> bool {
    unreasoned(text)
        && crate::risk::load(bridge.store().dir()).is_ok_and(|risk| risk.asks_need_a_reason())
        && !asks_an_agent(text, &Names::load(bridge, project).as_known())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_ask_names_one_of_the_five_on_its_own_line() {
        let ask = |end: &str| format!("{NEEDS_ANSWER_MARKER}\nBuy the domain?\n\n{end}");
        for why in [
            "Why only you: Very high risk.",
            "**Why only you:** spending money",
            "Why only you: this means spending real money.",
            "why only you: acting as you with Apple",
            "Why only you: acting as Pat with Apple",
            "Why only you: a sign-in on your Mac",
            "Why only you: your password",
            "Why only you: it takes a device in your hands.",
        ] {
            assert!(!unreasoned(&ask(why)), "{why}");
        }
        for why in [
            "",
            "Why only you:",
            "Why only you: it is your product.",
            "It needs spending money.",
            "```\nWhy only you: spending money.\n```",
        ] {
            assert!(unreasoned(&ask(why)), "{why}");
        }
        assert!(!unreasoned("It shipped. Which page next?"));
    }
}
