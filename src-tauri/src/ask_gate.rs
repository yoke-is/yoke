//! At YOLO an agent's ask says which of five things only a person can give. An outbox post that
//! asks and names none of them isn't posted: its sender hears to decide instead.
use crate::{
    addressed::Names,
    bridge::KitchenBridge,
    presence::{asks_an_agent, has_marker, prose, NEEDS_ANSWER_MARKER},
    risk::Autonomy,
};
use regex::Regex;
use std::sync::LazyLock;

/// How an ask names its reason, on a line of its own that the person reads too.
static WHY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?im)^[ \t>*_-]*why only you[ \t*_]*:[ \t*_]*(\S.*)$").expect("reason line")
});
/// The five, and the loss or commitment nobody can take back, which is Very high risk.
static REASON: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\bvery[ -]high[ -]risk\b|\b(?:can['’]?t|cannot|can not) be (?:undone|recovered|reversed)\b|\birreversibl|\bunrecoverabl|\bspend(?:s|ing)? (?:\w+ )?money\b|\bacting as (?:you\b|them\b|[^.\n]{1,40} with\b)|\b(?:sign|log)(?:ging|ing)?[ -]?in\b|\bpassword\b|\b2FA\b|\bdevices? in (?:your|their) hands?\b",
    )
    .expect("reasons")
});

/// What the sender of a refused ask is told.
pub(crate) const REFUSED: &str = "Not posted, and shown to no one: Autonomy is YOLO, and this asks a person without naming why only they can answer. If it needs one of these five, post it again under another file name, ending with a line that names it, such as \"Why only you: spending money.\": Very high risk, which covers anything that can't be undone; spending money; acting as you with people outside the project; a sign-in or password; a device in your hands. Otherwise decide it, do it, and say what you chose.";

/// Whether `text` asks a person and names none of the five.
fn unreasoned(text: &str) -> bool {
    has_marker(text, NEEDS_ANSWER_MARKER)
        && !WHY
            .captures_iter(&prose(text))
            .any(|why| REASON.is_match(&why[1]))
}

/// Whether the post `text` of agent `from` in `project`'s thread is refused. A question to another
/// agent is no person's, an agent given a lower level of its own may ask, and settings that can't
/// be read refuse nothing.
pub(crate) fn refuses(bridge: &KitchenBridge, project: &str, from: &str, text: &str) -> bool {
    let dir = bridge.store().dir();
    unreasoned(text)
        && crate::risk::load(dir).is_ok_and(|risk| risk.asks_need_a_reason())
        && crate::agent_autonomy::own_level(dir, project, from)
            .is_ok_and(|own| own.is_none_or(|level| level == Autonomy::Yolo))
        && !asks_an_agent(text, &Names::load(bridge, project).into_known())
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
            "**Why only you**: you need to sign in to Apple.",
            "Why only you: signing in to Clerk",
            "Why only you: it needs you to log in.",
            "Why only you: the 2FA code",
            "Why only you: this can't be undone.",
            "Why only you: an irreversible commitment",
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

    #[test]
    fn an_agent_given_a_lower_level_of_its_own_may_ask() {
        let rig = crate::bridge::tests::Rig::new();
        let p = rig.project("box", "k", "/");
        let dir = rig.bridge.store().dir();
        let yolo = crate::risk::Definitions {
            autonomy: Some(Autonomy::Yolo),
            ask_before_merging_at: crate::risk::Level::VeryHigh,
            ..Default::default()
        };
        crate::risk::save(dir, &yolo).unwrap();
        let level = crate::agent_autonomy::Setting {
            level: Some(Autonomy::Teammate),
            ..Default::default()
        };
        crate::agent_autonomy::set(dir, &yolo, &p.id, "cedar", level, "Ana", false, 0).unwrap();
        let ask = format!("{NEEDS_ANSWER_MARKER}\nBlue or green?");
        assert!(!refuses(&rig.bridge, &p.id, "cedar", &ask));
        assert!(refuses(&rig.bridge, &p.id, "birch", &ask));
    }
}
