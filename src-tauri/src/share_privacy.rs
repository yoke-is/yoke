//! Who can open a share link decides how much of its text is hidden. Every
//! share surface asks `Redaction::for_link` with the link's saved audience and
//! Hide sensitive data setting, so none of them picks kinds itself.

use crate::redact::{self, Kind, Level, People};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Audience {
    Members,
    Anyone,
    Domain(String),
}

#[derive(Clone, Debug)]
pub struct Redaction {
    level: Level,
    people: People,
}

impl Redaction {
    /// Members see everything in the app already, so their links hide nothing
    /// whatever `hide` says. Anyone with the link and anyone at a domain always
    /// get at least the floor; `hide` adds every other kind.
    pub fn for_link(audience: &Audience, hide: bool) -> Self {
        let level = match (audience, hide) {
            (Audience::Members, _) => Level::None,
            (_, false) => Level::Floor,
            (_, true) => Level::Full,
        };
        Redaction {
            level,
            people: People::default(),
        }
    }

    /// The people whose names are hidden at `Full`.
    pub fn with_people(mut self, people: People) -> Self {
        self.people = people;
        self
    }

    pub fn level(&self) -> Level {
        self.level
    }

    pub fn text(&self, text: &str) -> String {
        redact::redact(text, self.level, &self.people)
    }

    /// An author or mention field. At `Full` a name is hidden whole unless it
    /// is the host's or an agent's, known to Yoke or not.
    pub fn name(&self, name: &str) -> String {
        if self.level == Level::Full
            && !name.trim().is_empty()
            && !self.people.is_host(name)
            && !self.people.is_agent(name)
        {
            return redact::placeholder(Kind::Person, name.chars().count());
        }
        self.text(name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "ghp_ABCDEFGHIJKLMNOPQRSTUVWX";
    const INVITE: &str =
        "https://yoke.is/join/room1#k=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&i=abc";
    const CHIEF: &str = "https://chief.bot/shared/chat/abc123";

    fn sample() -> String {
        format!("Mail dana@example.com, key {KEY}, join {INVITE}, notes {CHIEF}")
    }

    #[test]
    fn members_get_nothing_hidden_whatever_hide_says() {
        for hide in [false, true] {
            let r = Redaction::for_link(&Audience::Members, hide);
            assert_eq!(r.level(), Level::None);
            assert_eq!(r.text(&sample()), sample());
            assert_eq!(r.name("Dana Example"), "Dana Example");
        }
    }

    #[test]
    fn outside_audiences_always_get_the_floor() {
        for audience in [Audience::Anyone, Audience::Domain("example.com".into())] {
            let r = Redaction::for_link(&audience, false);
            assert_eq!(r.level(), Level::Floor);
            let out = r.text(&sample());
            for gone in [KEY, INVITE, CHIEF] {
                assert!(!out.contains(gone), "{gone}: {out}");
            }
            assert!(out.contains("dana@example.com"), "{out}");
            assert_eq!(r.name("Dana Example"), "Dana Example");
        }
    }

    #[test]
    fn hide_hides_everything_it_knows() {
        for audience in [Audience::Anyone, Audience::Domain("example.com".into())] {
            let people = People {
                host: Some("Hollis Quent".into()),
                names: vec!["Dana Example".into()],
                agents: vec!["otter".into()],
                ..People::default()
            };
            let r = Redaction::for_link(&audience, true).with_people(people);
            assert_eq!(r.level(), Level::Full);
            let out = r.text(&format!("{} from Dana", sample()));
            for gone in [KEY, INVITE, CHIEF, "dana@example.com", "Dana"] {
                assert!(!out.contains(gone), "{gone}: {out}");
            }
            assert_eq!(r.name("Dana Example"), "\u{E000}n12\u{E001}");
            assert_eq!(r.name("Someone Unknown"), "\u{E000}n16\u{E001}");
            assert_eq!(r.name("Hollis Quent"), "Hollis Quent");
            assert_eq!(r.name("otter"), "otter");
            assert_eq!(r.name("@Otter"), "@Otter");
            assert_eq!(r.name("@hollis quent"), "@hollis quent");
        }
    }
}
