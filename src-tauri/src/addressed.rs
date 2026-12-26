//! Whether an agent's message is spoken to another agent, not to the person: "For Dragon: …",
//! "@dune, …". What it asks is then not the person's to answer. src/addressedLogic.ts decides the
//! same for this Mac's banners (test-fixtures/agent-addressed-posts.json).
use crate::bridge::KitchenBridge;
use crate::mention::{handles, mention_key};
use regex::Regex;
use std::collections::HashSet;
use std::sync::OnceLock;

/// Who a message can name, as `mention_key`s.
#[derive(Default)]
pub struct Names {
    /// Every project's Concierge: the only agents "For NAME:" can mean without an @, because other
    /// agents can be called an ordinary word ("For design: …").
    leads: HashSet<String>,
    /// What else reaches an agent after an @.
    agents: HashSet<String>,
    /// The host's own handles. They win over an agent's, so nothing asked of the host is missed.
    host: HashSet<String>,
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
            host: host.into_iter().flat_map(handles).collect(),
        }
    }

    /// The names known on this Mac for `project`'s thread, read without asking any kitchen. A list
    /// that can't be read names no one: a message too many reaches the person, never one too few.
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
        let signed_in = crate::auth::known_person().map(|p| p.name);
        let author = b.host_author().name;
        let host = [Some(author.as_str()), signed_in.as_deref()];
        Self::new(host.into_iter().flatten(), leads, agents)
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
        self.host.contains(&mention_key(name))
    }

    /// Whether `@handle` reaches the host: their own, or a group's that no agent has as its name.
    fn reaches_host(&self, handle: &str) -> bool {
        let handle = handle.trim_matches('_');
        let key = mention_key(handle);
        // A handle ends where its letters change script: "@DROdioさん" is DROdio. Which script
        // isn't read, so a longer name in the host's own non-Latin script counts as theirs too.
        let ends = |rest: &str| {
            !rest.starts_with(|c: char| c.is_ascii_alphanumeric() || "_-.".contains(c))
        };
        (self.host.iter()).any(|h| key.strip_prefix(h.as_str()).is_some_and(ends))
            || (matches!(key.as_str(), "all" | "all-people") && !self.agent(handle))
    }

    /// Whether `words`, without Yoke's markers, code or quotes, open by speaking to an agent and
    /// not to the host too, and @-mention the host nowhere.
    pub fn speaks_to_agent(&self, words: &str) -> bool {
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
                format!(r"(?:^|[^\p{{L}}\p{{M}}\p{{N}}@]){HANDLE}"),
                r"(?i)\A\s*for\s|[,;(]|\s(?:and|&|-)\s".into(),
                r"[.?!](?:\s|\z)".into(),
            ]
            .map(|p: String| Regex::new(&p).expect("valid"))
        });
        if (mention.captures_iter(words)).any(|m| self.reaches_host(&m[1])) {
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
            // Everyone it opens by naming: "For Dragon, AP and DROdio: …".
            let named = said.split([':', '—', '–', '\n']).next().unwrap_or_default();
            to_agent
                && !and
                    .split(named)
                    // A full stop can end the list or be inside a name: "John Q. Public".
                    .flat_map(|name| std::iter::once(name).chain(stop.split(name)))
                    .filter_map(|name| handles(&bare(name)).into_iter().next())
                    .any(|name| self.reaches_host(&name))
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
