//! Whether an agent's message is spoken to another agent, not to the person: "For Dragon: …",
//! "@dune, …". What it asks is then not the person's to answer. src/addressedLogic.ts decides the
//! same for this Mac's banners (test-fixtures/agent-addressed-posts.json).
use crate::auth::Standing;
use crate::bridge::KitchenBridge;
use crate::mention::{handles, mention_key};
use regex::Regex;
use std::collections::HashSet;
use std::sync::OnceLock;
use unicode_normalization::char::is_combining_mark;

/// What names are compared by, however they are spaced, joined or marked: a handle's letters and
/// digits alone. "李 雷" and "@李雷" are one name, as are "田中さくら" and "@田中-さくら".
fn name_key(name: &str) -> String {
    let lone_mark = |c: char| matches!(c, '\u{2B0}'..='\u{2FF}');
    mention_key(name)
        .chars()
        .filter(|&c| (c.is_alphanumeric() || is_combining_mark(c)) && !lone_mark(c))
        .collect()
}

/// Whether `said` is `name`, or one goes on from the other where a name can end: "李雷さん" and
/// "김민수님" name them, and "田中" is 田中さくら. Latin letters run on ("Anabel" isn't Ana). Other
/// scripts' longer names count too, so the host reads one message too many, never one too few.
fn same_name(said: &str, name: &str) -> bool {
    let goes_on = |short: &str, long: &str| {
        let Some(next) = long.strip_prefix(short) else {
            return false;
        };
        let (Some(last), Some(next)) = (short.chars().last(), next.chars().next()) else {
            return !short.is_empty();
        };
        !next.is_ascii_digit() && !(last.is_ascii_alphanumeric() && next.is_ascii_alphanumeric())
    };
    goes_on(name, said) || (said.chars().count() > 1 && goes_on(said, name))
}

/// Who a message can name.
#[derive(Default)]
pub struct Names {
    /// Every project's Concierge: the only agents "For NAME:" can mean without an @, because other
    /// agents can be called an ordinary word ("For design: …").
    leads: HashSet<String>,
    /// What else reaches an agent after an @.
    agents: HashSet<String>,
    /// The host's own names, as `name_key`s. They win over an agent's, so nothing asked of the host is missed.
    host: HashSet<String>,
    /// The host's account name isn't known yet, so no message can be told to leave them out.
    host_unknown: bool,
}

impl Names {
    pub fn new<'a>(
        host: impl IntoIterator<Item = &'a str>,
        leads: impl IntoIterator<Item = &'a str>,
        agents: impl IntoIterator<Item = &'a str>,
    ) -> Self {
        Self {
            leads: leads.into_iter().map(mention_key).collect(),
            agents: agents.into_iter().map(mention_key).collect(),
            host: host
                .into_iter()
                .flat_map(handles)
                .map(|h| name_key(&h))
                .collect(),
            host_unknown: false,
        }
    }

    /// The names known on this Mac for `project`'s thread, read without asking any kitchen. A list
    /// that can't be read names no one: a message too many reaches the person, never one too few.
    /// So none speaks to an agent alone either until the host's own account name is known.
    pub fn load(b: &KitchenBridge, project: &str) -> Self {
        let store = b.store();
        let projects = store.load_projects().ok().flatten().unwrap_or_default();
        let owners = crate::owners::load(store).unwrap_or_default();
        let shown = crate::agents::load_aliases(store).unwrap_or_default();
        let plow = crate::bots::load(store).unwrap_or_default();
        let sessions = crate::session_members::names(store, project);
        let slugs: Vec<String> = (projects.iter())
            .map(|p| crate::chat::agent::slug(&p.name))
            .collect();
        let agents = (owners.projects.get(project).into_iter())
            .flat_map(|of| of.keys())
            .chain((shown.projects.get(project).into_iter()).flat_map(|of| of.values()))
            .chain(plow.aliases.keys())
            .chain(&sessions)
            .chain(&slugs)
            .map(String::as_str);
        let leads = projects.iter().map(crate::chat::agent::chief);
        // The window mentions them by their signed-in name, agents by the Mac's.
        let author = b.host_author().name;
        let standing = crate::auth::standing();
        let signed_in = match &standing {
            Standing::SignedIn(p) => Some(p.name.as_str()),
            Standing::NotYet | Standing::SignedOut => None,
        };
        let host = [Some(author.as_str()), signed_in];
        Self {
            host_unknown: standing == Standing::NotYet,
            ..Self::new(host.into_iter().flatten(), leads, agents)
        }
    }

    /// Judged by the host's names known so far, where taking a message to them as one to an agent
    /// loses nothing.
    pub fn into_known(self) -> Self {
        Self {
            host_unknown: false,
            ..self
        }
    }

    pub fn host_unknown(&self) -> bool {
        self.host_unknown
    }

    fn lead(&self, name: &str) -> bool {
        self.leads.contains(&mention_key(name)) && !self.is_host(name)
    }

    fn agent(&self, handle: &str) -> bool {
        let key = mention_key(handle);
        self.lead(handle)
            || ((key == "all-agents" || self.agents.contains(&key)) && !self.is_host(handle))
    }

    /// Whether `name`, in the list "For …:" gives, is an agent's.
    fn listed(&self, name: &str) -> bool {
        name.strip_prefix('@')
            .map_or_else(|| self.lead(name), |handle| self.agent(handle))
    }

    fn is_host(&self, name: &str) -> bool {
        self.host.contains(&name_key(name))
    }

    /// Whether `name` is the host's, or a group's that reaches them and no agent has as its name.
    fn reaches_host(&self, name: &str) -> bool {
        let said = name_key(name);
        let group = |g: &&str| same_name(&said, &name_key(g)) && !self.agent(g);
        self.host.iter().any(|h| same_name(&said, h)) || ["all", "all-people"].iter().any(group)
    }

    /// Whether `words`, without Yoke's markers, code or quotes, open by speaking to an agent and
    /// not to the host too, and @-mention the host nowhere. Never while the host isn't known.
    pub fn speaks_to_agent(&self, words: &str) -> bool {
        if self.host_unknown {
            return false;
        }
        static RE: OnceLock<[Regex; 6]> = OnceLock::new();
        let [before, by_name, by_handle, mention, and, stop] = RE.get_or_init(|| {
            const HANDLE: &str = r"@([\p{L}\p{N}_](?:[\p{L}\p{M}\p{N}_.-]*[\p{L}\p{M}\p{N}_])?)";
            [
                // Who wrote it, the tasks it is about and an ARCI letter can come first.
                r"\A\s*(?:\*\*[^*\n]+:\*\*\s+)?(?:re: \S+\s+)*[*_]*(?:\[[ARCI]\]\s*)?[*_]*".into(),
                r"\A(?i:for)\s+([^\n:,—–]{1,80})[:,—–]".into(),
                // A bare "@dune is stuck" or "@dune can't" is about the agent, not to it.
                format!(
                    r"\A(?i:for\s+)?{HANDLE}(?:[\s,]+@[\w.-]+)*[*_]*(?:\s*[:,—–]|\s+(?i:please|what|which|who|when|where|why|how|(?:can|could|will|would|do|did|are|were|have|should|shall|may)\s+(?:you|we|i))\b)"
                ),
                format!(r"\A{HANDLE}((?:[^\S\n]+[\p{{L}}\p{{M}}\p{{N}}_.-]+){{0,3}})"),
                r"(?i)\A\s*for\s|[,;(，、；（]|\s(?:and|&|-)\s".into(),
                r"[.?!](?:\s|\z)|[。？！]".into(),
            ]
            .map(|p: String| Regex::new(&p).expect("valid"))
        });
        // An agent may write a whole name after the @, spaces and all: "@李 雷".
        let mentioned = |(at, _): (usize, &str)| {
            // An address ("me@ana.com") mentions no one.
            if words[..at].ends_with(|c: char| c.is_ascii_alphanumeric() || c == '@') {
                return false;
            }
            let Some(m) = mention.captures(&words[at..]) else {
                return false;
            };
            let mut said = m[1].to_string();
            self.reaches_host(&said)
                || m[2].split_whitespace().any(|word| {
                    said.push_str(word);
                    self.reaches_host(&said)
                })
        };
        if words.match_indices('@').any(mentioned) {
            return false;
        }
        let bare = |name: &str| {
            name.trim_matches(|c: char| c.is_whitespace() || "*_".contains(c))
                .to_string()
        };
        // "**For Dragon:**" is written as a signature is, so the start is tried as it stands too.
        let as_written = words.trim_start_matches(|c: char| c.is_whitespace() || "*_".contains(c));
        let after = &words[before.find(words).map_or(0, |m| m.end())..];
        [as_written, after].into_iter().any(|said| {
            let to_agent = by_handle.captures(said).is_some_and(|m| self.agent(&m[1]))
                || by_name
                    .captures(said)
                    .is_some_and(|m| and.split(&m[1]).all(|name| self.listed(&bare(name))));
            // Everyone it opens by naming: "For Dragon, AP and Marlow: …".
            let named = said
                .split([':', '：', '—', '–', '\n'])
                .next()
                .unwrap_or_default();
            to_agent
                && !and
                    .split(named)
                    // A full stop can end the list or be inside a name: "John Q. Public".
                    .flat_map(|name| std::iter::once(name).chain(stop.split(name)))
                    .any(|name| self.reaches_host(name))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::Names;

    #[test]
    fn a_host_whose_name_holds_a_full_stop_is_known_beside_an_agent() {
        let names = Names::new(["John Q. Public"], ["Dragon"], []);
        assert!(!names.speaks_to_agent("@Dragon, John Q. Public: should I ship it?"));
        assert!(!names.speaks_to_agent("For Dragon, John. Should I ship it?"));
        assert!(names.speaks_to_agent("For Dragon: should I ship it?"));
    }
}
