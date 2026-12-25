//! The standing part of a preamble: the instructions that read the same in one message to an agent
//! after another. It goes once per conversation. After that a message names it by its key, and
//! carries only what is its own.
//!
//! Yoke keeps no note of what it sent, since such a note goes stale when the agent compacts its
//! conversation or starts another. It asks the conversation instead ([`look_script`]): on the
//! agent's Mac, the end of its session log shows whether the whole text is there, under a key made
//! of the text, the session, its launch and its account, and nothing was compacted since. Any other
//! answer, or none, sends the text in full.
//!
//! An agent can still compact its conversation between that look and the message's turn, so the look
//! also leaves the text in a file on the agent's Mac, and the short form says when to read it.

use sha2::{Digest, Sha256};

use crate::quote::sh_quote;

/// How both lines around the standing part start, before its key.
const LINE: &str = "[Yoke standing instructions ";
// A comma, since a key can end in letters that read as a word (`bd`).
const BEGIN: &str = ", begin. They also hold for each later message that names this key.]\n";
const END: &str = ", end]\n";
/// The folder of the standing texts, under the agent's home folder.
const DIR: &str = ".yoke/standing";
/// What each line of a look's answer starts with, so a login shell's own words are never read as one.
const SAYS: &str = "yoke-standing ";
/// How much of the end of a session log a look reads: several times what a lead's log grows by
/// between two compactions, and little enough to read before each message.
const TAIL: u32 = 16 * 1024 * 1024;

fn digest(text: &str) -> String {
    let hash = Sha256::digest(text.as_bytes());
    hash.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// `text` between the two lines that mark it, under a key that names the text alone.
pub fn wrap(text: &str) -> String {
    let key = digest(text);
    format!("{LINE}{key}{BEGIN}{text}{LINE}{key}{END}")
}

/// A rendered message, cut around its standing part.
#[derive(Debug, PartialEq)]
pub struct Parts<'a> {
    before: &'a str,
    pub text: &'a str,
    after: &'a str,
    /// The text's own key.
    pub hash: &'a str,
}

/// `body`'s standing part, when it carries one in full as [`wrap`] wrote it.
pub fn parts(body: &str) -> Option<Parts<'_>> {
    let at = body.find(&format!("\n{LINE}"))? + 1;
    let (hash, rest) = body[at + LINE.len()..].split_once(BEGIN)?;
    let (text, after) = rest.split_once(&format!("{LINE}{hash}{END}"))?;
    (digest(text) == hash).then_some(Parts {
        before: &body[..at],
        text,
        after,
        hash,
    })
}

/// What a look at an agent's conversation found.
#[derive(Debug, Default, PartialEq)]
pub struct Look {
    /// The conversation: its session, launch and account. `None` when the swarm doesn't say.
    conversation: Option<String>,
    /// The keys whose whole text is in the conversation since it was last compacted.
    has: Vec<String>,
}

impl Look {
    /// Reads what [`look_script`] printed.
    pub fn read(out: &str) -> Look {
        let mut look = Look::default();
        for line in out.lines().filter_map(|l| l.strip_prefix(SAYS)) {
            match line.split_once(' ') {
                Some(("in", who)) => look.conversation = Some(digest(who)),
                Some(("has", key)) => look.has.push(key.to_string()),
                // Compacted, or a line that couldn't be read and may say so.
                _ => look.has.clear(),
            }
        }
        look
    }
}

/// `body` as the agent `look` was taken of should get it: without its standing part when the
/// conversation has it, else in full, under the key a later look can find it by.
pub fn dress(body: &str, look: &Look) -> String {
    let (Some(p), Some(conversation)) = (parts(body), &look.conversation) else {
        return body.to_string();
    };
    let key = format!("{}-{conversation}", p.hash);
    let standing = if look.has.contains(&key) {
        format!(
            "- The standing instructions with the key {key}, which came
  in full earlier in this conversation, hold for this message. If you can't read them there word for word, from
  the line that begins them to the line that ends them (a summary doesn't count), read
  all of ~/{DIR}/{}.md before you do anything else.
",
            p.hash
        )
    } else {
        format!("{LINE}{key}{BEGIN}{}{LINE}{key}{END}", p.text)
    };
    format!("{}{standing}{}", p.before, p.after)
}

/// Picks out of a session log's lines the ones that bear on the standing text `$f` under `$hash`:
/// `compacted` for a compaction (or its summary, which may quote the text), `has KEY` for a message
/// to the agent that holds all of it, and `unread` for a line that isn't whole JSON. The `grep`
/// ahead of it passes it few lines: quotes inside a logged string are escaped, so a tool's output
/// that shows a compaction isn't one of them. It also passes any line that doesn't end as a record
/// does, and the log's last line comes whatever it is, since either may be a compaction cut short.
const PICK: &str = r#"def words: if type == "string" then . elif type == "array" then map(.text? // "") | join("\n") else "" end;
def has: . as $t | ([match("\\[Yoke standing instructions (" + $hash + "-[0-9a-f]{16}), begin"; "g").captures[0].string] | unique[]) as $k
  | select($t | contains($line + $k + $begin + $text + $line + $k + $end)) | "has " + $k;
(try fromjson catch "unread") | if . == "unread" then .
elif type != "object" then empty
elif .subtype? == "compact_boundary" or .isCompactSummary? == true or .type? == "compacted" then "compacted"
elif .type? == "user" and .isSidechain? != true then .message.content? | words | has
elif .type? == "response_item" and .payload.role? == "user" then .payload.content? | words | has
else empty end"#;

/// The script that takes a look on the agent's Mac: it writes the standing text to its file, then
/// says which conversation `agent` of the swarm `kitchen` (a name or an id) is in and what of the
/// text that has. When it can't write the file it says nothing, so the short form always names one. `root` is the swarm runtime's folder when it isn't that Mac's own default. It
/// prints less, never something else, for a swarm, session or log it can't find or read.
pub fn look_script(root: Option<&str>, kitchen: &str, agent: &str, p: &Parts) -> String {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(p.text);
    let root = root.map_or("\"${KITCHEN_HOME:-$HOME/.kitchen}\"".into(), sh_quote);
    format!(
        r#"umask 077
hash={hash}; d="$HOME/{DIR}"; f="$d/$hash.md"
mkdir -p "$d" && /usr/bin/base64 --decode > "$d/.$hash.$$" <<'YOKE_DATA_END' && mv -f "$d/.$hash.$$" "$f" || exit 0
{b64}
YOKE_DATA_END
find "$d" -type f -mtime +30 -exec rm -f {{}} +
root={root}; k={kitchen}; a={agent}
s=$(jq -r --arg k "$k" 'select(.name == $k) | input_filename' "$root"/kitchens/*/project.json 2>/dev/null)
[ -n "$s" ] || s="$root/kitchens/$k/project.json"
s="${{s%/project.json}}/state.json"
[ -f "$s" ] || exit 0
c=$(jq -c --arg a "$a" '[.agents[] | select(.name == $a)] | select(length == 1) | .[0] | select((.session // "") != "")' "$s") && [ -n "$c" ] || exit 0
get() {{ printf '%s' "$c" | jq -r "$1 // \"\""; }}
log=
case $(get .backend) in
  claude) log=$(get .transcript) ;;
  codex)
    home=$(jq -r --arg n "$(get .account)" '.accounts[$n].codex_home // ""' "$root/kitchen.json" 2>/dev/null)
    [ -n "$home" ] || [ -n "$(get .account)" ] || home="${{CODEX_HOME:-$HOME/.codex}}"
    [ -z "$home" ] || log=$(find "$home/sessions" -type f -name "rollout-*-$(get .session).jsonl" 2>/dev/null) ;;
esac
printf '%s' "$c" | jq -r '"{SAYS}in " + ([.session, .execution, .account] | tojson)'
[ -f "$log" ] || exit 0
{{ tail -c {TAIL} "$log" | LC_ALL=C grep -aE '[^\]"compact|"isCompactSummary":true|{NAMES}{hash}-|[^}}]$'; tail -n 1 "$log"; }} | jq -rR --arg hash "$hash" --rawfile text "$f" --arg line {line} --arg begin {begin} --arg end {end} {pick} | sed 's/^/{SAYS}/'
"#,
        hash = p.hash,
        kitchen = sh_quote(kitchen),
        agent = sh_quote(agent),
        NAMES = LINE.trim_start_matches('['),
        line = sh_quote(LINE),
        begin = sh_quote(BEGIN),
        end = sh_quote(END.trim_end()),
        pick = sh_quote(PICK),
    )
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use crate::chat::Author;
    use crate::store::Project;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::time::{Duration, Instant};

    /// `body` as an agent whose conversation has its standing part gets it.
    pub(crate) fn already_there(body: &str) -> String {
        let p = parts(body).unwrap();
        let conversation = "0123456789abcdef".to_string();
        let look = Look {
            has: vec![format!("{}-{conversation}", p.hash)],
            conversation: Some(conversation),
        };
        dress(body, &look)
    }

    /// A swarm named `k` whose lead has a session log, on this Mac or on the fake Mac `box`.
    struct Swarm {
        rig: Rig,
        project: Project,
        codex: bool,
        session: String,
        launch: String,
        account: Option<String>,
        sent: usize,
    }

    impl Swarm {
        fn new(host: &str, codex: bool) -> Swarm {
            let mut rig = Rig::new();
            // The look's answer is under test here, not how fast a busy Mac gives it.
            rig.bridge.look_timeout = Duration::from_secs(60);
            let project = rig.project(host, "k", "/work/p");
            let s = Swarm {
                rig,
                project,
                codex,
                session: "aaaa-1".into(),
                launch: "launch-1".into(),
                account: None,
                sent: 0,
            };
            let kitchens = s.home().join(".kitchen/kitchens");
            fs::create_dir_all(kitchens.join("i1")).unwrap();
            fs::create_dir_all(kitchens.join("i2")).unwrap();
            fs::write(kitchens.join("i1/project.json"), r#"{"name":"k"}"#).unwrap();
            fs::write(kitchens.join("i2/project.json"), r#"{"name":"other"}"#).unwrap();
            fs::write(
                s.home().join(".kitchen/kitchen.json"),
                serde_json::json!({"accounts": {"spare": {"codex_home": s.home().join("spare")}}})
                    .to_string(),
            )
            .unwrap();
            s.state();
            s.log("{}");
            s
        }

        fn home(&self) -> &Path {
            self.rig.dir.path()
        }

        fn log_path(&self) -> PathBuf {
            let home = match self.account {
                Some(_) => "spare",
                None => ".codex",
            };
            match self.codex {
                true => self.home().join(home).join(format!(
                    "sessions/2026/12/24/rollout-2026-12-24T05-39-01-{}.jsonl",
                    self.session
                )),
                false => self.home().join(format!("{}.jsonl", self.session)),
            }
        }

        fn state(&self) {
            let agent = |name: &str, session: &str| {
                serde_json::json!({
                    "name": name, "session": session, "execution": self.launch,
                    "account": self.account,
                    "backend": if self.codex { "codex" } else { "claude" },
                    "transcript": (!self.codex).then(|| self.log_path()),
                })
            };
            let state = serde_json::json!({"version": 12, "agents": {
                "sous": agent("sous", &self.session), "eng": agent("eng", "bbbb-2")}});
            fs::write(
                self.home().join(".kitchen/kitchens/i1/state.json"),
                state.to_string(),
            )
            .unwrap();
        }

        fn log(&self, line: &str) {
            use std::io::Write;
            let path = self.log_path();
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let mut f = fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .unwrap();
            writeln!(f, "{line}").unwrap();
        }

        /// The lead's turn on `body` starts.
        fn hears(&self, body: &str) {
            let line = match self.codex {
                true => serde_json::json!({"type": "response_item", "payload": {"type": "message",
                    "role": "user", "content": [{"type": "input_text", "text": "Ticket:"},
                    {"type": "input_text", "text": body}]}}),
                false => serde_json::json!({"type": "user", "isSidechain": false,
                    "message": {"role": "user", "content": body}}),
            };
            self.log(&line.to_string());
        }

        fn compacts(&self) {
            self.log(match self.codex {
                true => r#"{"type":"compacted","payload":{"message":""}}"#,
                false => {
                    r#"{"type":"system","subtype":"compact_boundary","content":"Conversation compacted"}"#
                }
            });
        }

        /// Each look runs `first` before its first `jq`.
        fn look_first(&self, first: &str) {
            use std::os::unix::fs::PermissionsExt;
            let jq = self.home().join("jq");
            let script = format!("#!/bin/sh\n{first}\nPATH=/usr/bin:/opt/homebrew/bin:/usr/local/bin exec jq \"$@\"\n");
            fs::write(&jq, script).unwrap();
            fs::set_permissions(&jq, fs::Permissions::from_mode(0o755)).unwrap();
        }

        /// The ticket a message from the host becomes.
        fn send(&mut self) -> String {
            self.sent += 1;
            let id = format!("01JMSG{}", self.sent);
            let author: Author = self.rig.bridge.host_author();
            self.rig
                .bridge
                .send_ticket_with_id(&self.project, "sous", "hello", None, &author, &id)
                .unwrap();
            let calls = self.rig.calls();
            let ticket = calls.iter().rfind(|c| c[0] == "ticket").unwrap();
            let body = ticket.last().unwrap().clone();
            // Whichever form it is, it says where to answer, who wrote it and what they wrote.
            assert!(body.contains(&format!("~/.yoke/replies/{id}.md")), "{body}");
            assert!(body.contains("This message is from Pat, sent"), "{body}");
            assert!(body.trim_end().ends_with("hello"), "{body}");
            body
        }

        /// Sends one the lead hears, so the next is short.
        fn told(host: &str, codex: bool) -> Swarm {
            let mut s = Swarm::new(host, codex);
            let first = s.send();
            assert!(is_full(&first), "{first}");
            s.hears(&first);
            let next = s.send();
            assert!(!is_full(&next), "{next}");
            s
        }
    }

    fn is_full(body: &str) -> bool {
        let full = body.contains("Never idle:");
        assert_eq!(full, parts_of_sent(body), "{body}");
        full
    }

    fn parts_of_sent(body: &str) -> bool {
        body.contains(", begin. They also hold for each later message")
    }

    const EACH: [(&str, bool); 4] = [
        ("local", false),
        ("local", true),
        ("box", false),
        ("box", true),
    ];

    #[test]
    fn a_second_message_carries_only_its_own_part_and_says_where_the_rest_is() {
        for (host, codex) in EACH {
            let mut s = Swarm::told(host, codex);
            let short = s.send();
            assert!(!is_full(&short) && short.len() < 4096, "{short}");
            // The file it names is there, with the text word for word.
            let at = short.find("~/.yoke/standing/").unwrap();
            let file = short[at + 2..].split_whitespace().next().unwrap();
            let kept = fs::read_to_string(s.home().join(file)).unwrap();
            assert!(
                kept.contains("Never idle:") && kept.contains("pull"),
                "{kept}"
            );
            // A short one doesn't end the time the first counts for.
            s.hears(&short);
            assert!(!is_full(&s.send()));
        }
    }

    #[test]
    fn a_compacted_conversation_gets_them_again() {
        for (host, codex) in EACH {
            let mut s = Swarm::told(host, codex);
            s.compacts();
            let again = s.send();
            assert!(is_full(&again), "{host} codex {codex}");
            s.hears(&again);
            assert!(!is_full(&s.send()), "{host} codex {codex}");
        }
    }

    #[test]
    fn a_compaction_summary_that_quotes_them_doesnt_count() {
        let mut s = Swarm::told("local", false);
        let full = {
            s.compacts();
            s.send()
        };
        s.log(
            &serde_json::json!({"type": "user", "isCompactSummary": true,
                "message": {"role": "user", "content": full}})
            .to_string(),
        );
        assert!(is_full(&s.send()));
        // Nor does a tool's output, a subagent's message, or part of the text.
        s.log(&serde_json::json!({"type": "assistant", "message": {"content": full}}).to_string());
        s.log(
            &serde_json::json!({"type": "user", "isSidechain": true, "message": {"content": full}})
                .to_string(),
        );
        s.hears(&full.replace("Never idle:", "Never idle"));
        assert!(is_full(&s.send()));
        s.hears(&full);
        assert!(!is_full(&s.send()));
    }

    #[test]
    fn a_restarted_lead_or_one_on_another_account_gets_them_again() {
        type Change = fn(&mut Swarm);
        let changes: [(&str, Change); 3] = [
            ("a new conversation", |s| s.session = "cccc-3".into()),
            ("a relaunch", |s| s.launch = "launch-2".into()),
            ("another account", |s| s.account = Some("spare".into())),
        ];
        for (host, codex) in EACH {
            for (what, change) in changes {
                let mut s = Swarm::told(host, codex);
                let old = fs::read_to_string(s.log_path()).unwrap();
                change(&mut s);
                s.state();
                // The log goes along, as it does when a conversation is moved or resumed.
                s.log(old.trim_end());
                let again = s.send();
                assert!(is_full(&again), "{what}, {host} codex {codex}");
                s.hears(&again);
                assert!(!is_full(&s.send()), "{what}, {host} codex {codex}");
            }
        }
    }

    #[test]
    fn a_changed_setting_sends_them_again() {
        let mut s = Swarm::told("local", false);
        s.rig.bridge.store().set_guidelines("Be brief.").unwrap();
        let again = s.send();
        assert!(is_full(&again) && again.contains("Be brief."), "{again}");
        s.hears(&again);
        assert!(!is_full(&s.send()));
        // Back to a setting it was already told in this conversation: the message names that one.
        s.rig.bridge.store().set_guidelines("").unwrap();
        assert!(!is_full(&s.send()));
    }

    #[test]
    fn when_it_cant_tell_it_sends_them_in_full() {
        type Break = fn(&Swarm);
        let breaks: [(&str, Break); 9] = [
            ("no log", |s| fs::remove_file(s.log_path()).unwrap()),
            ("a line cut short", |s| {
                s.log(r#"{"type":"system","subtype":"compact_bound"#)
            }),
            ("no state", |s| {
                fs::remove_file(s.home().join(".kitchen/kitchens/i1/state.json")).unwrap()
            }),
            ("a broken state", |s| {
                fs::write(s.home().join(".kitchen/kitchens/i1/state.json"), "{").unwrap()
            }),
            ("a state without the lead", |s| {
                fs::write(
                    s.home().join(".kitchen/kitchens/i1/state.json"),
                    r#"{"agents":{}}"#,
                )
                .unwrap()
            }),
            ("two swarms of that name", |s| {
                fs::write(
                    s.home().join(".kitchen/kitchens/i2/project.json"),
                    r#"{"name":"k"}"#,
                )
                .unwrap()
            }),
            ("a swarm of another name", |s| {
                fs::write(
                    s.home().join(".kitchen/kitchens/i1/project.json"),
                    r#"{"name":"z"}"#,
                )
                .unwrap()
            }),
            ("a runtime it doesn't know", |s| {
                let path = s.home().join(".kitchen/kitchens/i1/state.json");
                let state = fs::read_to_string(&path).unwrap();
                fs::write(
                    path,
                    state.replace("claude", "gemini").replace("codex", "gemini"),
                )
                .unwrap()
            }),
            ("no room for the file", |s| {
                fs::remove_dir_all(s.home().join(".yoke/standing")).unwrap();
                fs::write(s.home().join(".yoke/standing"), "").unwrap()
            }),
        ];
        for (host, codex) in EACH {
            for (what, spoil) in breaks {
                let mut s = Swarm::told(host, codex);
                spoil(&s);
                assert!(is_full(&s.send()), "{what}, {host} codex {codex}");
            }
        }
    }

    /// A message that joins a queued one is kept whole here, so that sent again on its own it is
    /// dressed for the conversation as it is then.
    #[test]
    fn a_message_that_waits_is_dressed_each_time_it_goes() {
        for host in ["local", "box"] {
            let s = Swarm::told(host, false);
            let b = &s.rig.bridge;
            s.rig.kitchen_cases(
                r#"  ticket) echo '{"status":"queued","ticket":"t1"}' ;;
  status) echo '{"tickets":[{"id":"t1","status":"queued"}]}' ;;"#,
            );
            let author = b.host_author();
            for id in ["01JFIRST", "01JJOINS"] {
                b.send_ticket_with_id(&s.project, "sous", "hello", None, &author, id)
                    .unwrap();
            }
            let in_folder = |id: &str| {
                let dir = s.home().join(crate::waiting::folder(&s.project.id, "sous"));
                fs::read_dir(dir)
                    .unwrap()
                    .map(|f| fs::read_to_string(f.unwrap().path()).unwrap())
                    .find(|t| t.contains(&format!("~/.yoke/replies/{id}.md")))
                    .unwrap()
            };
            assert!(!is_full(&in_folder("01JJOINS")), "{host}");
            let kept = |id: &str| crate::waiting::kept(b.store().dir(), id).unwrap();
            for id in ["01JFIRST", "01JJOINS"] {
                assert!(is_full(&kept(id).body), "{host} {id}");
            }
            let k = b.kitchen_of(&s.project).unwrap();
            b.copy_waiting(&k, &kept("01JFIRST"));
            assert!(!is_full(&in_folder("01JFIRST")), "{host}");
            let resent = || {
                b.resend_waiting(&s.project, &kept("01JJOINS")).unwrap();
                let calls = s.rig.calls();
                calls
                    .iter()
                    .rfind(|c| c[0] == "ticket")
                    .unwrap()
                    .last()
                    .unwrap()
                    .clone()
            };
            assert!(!is_full(&resent()), "{host}");
            s.compacts();
            assert!(is_full(&resent()), "{host}");
        }
    }

    #[test]
    fn a_slow_look_is_given_up_and_the_message_goes_in_full() {
        assert_eq!(Rig::new().bridge.look_timeout, Duration::from_secs(5));
        for host in ["local", "box"] {
            let mut s = Swarm::told(host, false);
            s.look_first("sleep 90");
            s.rig.bridge.look_timeout = Duration::from_secs(1);
            let from = Instant::now();
            assert!(is_full(&s.send()), "{host}");
            assert!(from.elapsed() < Duration::from_secs(25), "{host}");
        }
    }

    #[test]
    fn a_stop_during_the_look_keeps_a_waiting_copy_from_being_written() {
        for host in ["local", "box"] {
            let s = Swarm::told(host, false);
            let b = &s.rig.bridge;
            let author = b.host_author();
            s.rig
                .kitchen_cases(r#"  ticket) echo '{"status":"queued","ticket":"t1"}' ;;"#);
            b.send_ticket_with_id(&s.project, "sous", "hello", None, &author, "01JFIRST")
                .unwrap();
            let kept = || crate::waiting::kept(b.store().dir(), "01JFIRST").unwrap();
            let k = b.kitchen_of(&s.project).unwrap();
            let stopped = b.store().dir().join(crate::stop::FILE);
            let folder = s.home().join(crate::waiting::folder(&s.project.id, "sous"));
            s.look_first(&format!("touch {}", sh_quote(&stopped.to_string_lossy())));
            b.copy_waiting(&k, &kept());
            assert!(stopped.exists(), "{host}: the look ran");
            assert!(!folder.exists(), "{host}");
            // After Resume it is written.
            s.look_first("");
            fs::remove_file(&stopped).unwrap();
            b.copy_waiting(&k, &kept());
            assert_eq!(fs::read_dir(&folder).unwrap().count(), 1, "{host}");
        }
    }

    #[test]
    fn a_stop_during_the_look_keeps_the_message_from_going() {
        for host in ["local", "box"] {
            // With nothing waiting, and with a queued message it would join.
            for joins in [false, true] {
                let s = Swarm::told(host, false);
                let b = &s.rig.bridge;
                let author = b.host_author();
                s.rig.kitchen_cases(
                    r#"  ticket) echo '{"status":"queued","ticket":"t1"}' ;;
  status) echo '{"tickets":[{"id":"t1","status":"queued"}]}' ;;"#,
                );
                let send = |id| b.send_ticket_with_id(&s.project, "sous", "hi", None, &author, id);
                if joins {
                    send("01JFIRST").unwrap();
                }
                let tickets = || s.rig.calls().iter().filter(|c| c[0] == "ticket").count();
                let before = tickets();
                let stopped = b.store().dir().join(crate::stop::FILE);
                s.look_first(&format!("touch {}", sh_quote(&stopped.to_string_lossy())));
                let refused = send("01JSECOND").map(drop).unwrap_err();
                assert!(stopped.exists(), "{host}: the look ran");
                assert_eq!(
                    refused.to_string(),
                    "Yoke is stopped. The message was not delivered.",
                    "{host}"
                );
                assert_eq!(tickets(), before, "{host} joins {joins}");
                assert!(crate::waiting::kept(b.store().dir(), "01JSECOND").is_none());
                let folder = s.home().join(crate::waiting::folder(&s.project.id, "sous"));
                let written = fs::read_dir(folder).into_iter().flatten().any(|f| {
                    fs::read_to_string(f.unwrap().path())
                        .unwrap()
                        .contains("01JSECOND")
                });
                assert!(!written, "{host} joins {joins}");
            }
        }
    }

    /// As a log ends while its agent is still writing to it, or after a crash.
    #[test]
    fn a_record_cut_short_sends_them_in_full() {
        let cut = [
            r#"{"type":"comp"#,
            // It ends as a whole line does.
            r#"{"type":"comp","payload":{"a":1}"#,
        ];
        for (host, codex) in EACH {
            for torn in cut {
                let mut s = Swarm::told(host, codex);
                let whole = fs::read_to_string(s.log_path()).unwrap();
                fs::write(s.log_path(), format!("{whole}{torn}")).unwrap();
                assert!(is_full(&s.send()), "{torn}, {host} codex {codex}");
                // A last line that is whole, with no newline yet, isn't cut short.
                fs::write(s.log_path(), whole.trim_end()).unwrap();
                assert!(!is_full(&s.send()), "{host} codex {codex}");
            }
            // One that later lines came after.
            let mut s = Swarm::told(host, codex);
            s.log(cut[0]);
            s.log("{}");
            assert!(is_full(&s.send()), "{host} codex {codex}");
        }
    }

    /// An iMessage goes to its swarm by the runtime's id alone, which a look doesn't resolve.
    #[test]
    fn a_message_pinned_to_a_swarms_id_goes_in_full() {
        for (host, codex) in EACH {
            let mut s = Swarm::told(host, codex);
            s.project.kitchen.name = format!("{}i1", crate::store::BY_KITCHEN_ID);
            assert!(is_full(&s.send()), "{host} codex {codex}");
        }
    }

    #[test]
    fn one_still_waiting_in_the_queue_doesnt_count_yet() {
        let mut s = Swarm::new("local", false);
        let first = s.send();
        assert!(is_full(&s.send()));
        s.hears(&first);
        assert!(!is_full(&s.send()));
    }

    #[test]
    fn a_look_that_says_nothing_leaves_the_message_as_it_was() {
        let body = crate::preamble::render_with(
            "01J",
            &crate::preamble::Scope::default(),
            &Author::default(),
            "",
            "hi",
            0,
        );
        assert_eq!(dress(&body, &Look::read("")), body);
        assert_eq!(dress(&body, &Look::read("Welcome!\nhas x\n")), body);
        assert_eq!(dress("a notice", &Look::read("")), "a notice");
    }

    /// A message can hold a whole ticket someone pasted: only the ticket's own standing part goes.
    #[test]
    fn a_pasted_standing_part_stays_in_the_persons_words() {
        let scope = crate::preamble::Scope::default();
        let render = |text: &str| {
            crate::preamble::render_with("01J", &scope, &Author::default(), "", text, 0)
        };
        let pasted = render("hi");
        let short = already_there(&render(&pasted));
        let (head, words) = short.split_once("[End of Yoke preamble").unwrap();
        assert!(!head.contains("Never idle:"), "{head}");
        assert!(
            words.contains("Never idle:") && words.contains(LINE),
            "{words}"
        );
    }
}
