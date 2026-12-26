//! Which model wrote each of the Concierge's replies. Kitchen says only which model an agent was
//! started on, and nothing when it runs on its runtime's default, so the name comes from the
//! agent's own session log, which records the model of every turn. Only that name leaves the log.

use super::*;
use crate::quote::sh_quote;

/// How long after a reply its model is still looked for. The reply shows at once; its model is
/// noted by the next read of the project's activity.
const LOOK_FOR_MS: u64 = 5 * 60 * 1000;
/// Replies looked up in one read, the newest first.
const AT_ONCE: usize = 20;

/// `set -- KIND LOG SESSION [ID UNTIL]…`: for each pair, one line with the model of the turns that
/// name message ID in something the agent itself wrote, no later than UNTIL (UTC). An agent's reply
/// file carries the message's id, so the reply's own turn is one of them. The line is empty when
/// there are none, or when they ran on different models: a message can have several replies, a turn
/// can name one it didn't write, and the log doesn't say reliably which turn wrote which. A turn
/// after UNTIL, such as one after the agent was restarted on another model, doesn't count.
/// Kitchen names no log for a Codex agent, which keeps its own under its session's id, in the
/// folder of the account it runs on: the usual one, or one `kitchen.json` names. Only the end of a
/// log is read: one can be over a gigabyte, and the reply is minutes old.
const SCRIPT: &str = r#"LC_ALL=C; export LC_ALL
kind=$1 log=$2 session=$3; shift 3
if [ "$kind" = codex ]; then
  log=$({
    printf '%s\n' "$HOME/.codex"
    grep -o '"codex_home": *"[^"]*"' "${KITCHEN_HOME:-$HOME/.kitchen}/kitchen.json" 2>/dev/null | sed 's/^"codex_home": *"//; s/"$//'
    [ -z "$CODEX_HOME" ] || printf '%s\n' "$CODEX_HOME"
  } | while IFS= read -r home; do
    find "$home/sessions" -name "*-$session.jsonl" 2>/dev/null
  done | head -n 1)
fi
[ -f "$log" ] || exit 0
while [ $# -ge 2 ]; do
  tail -c 8388608 "$log" | grep -F -e "$1" -e '"type":"turn_context"' | awk -v kind="$kind" -v id="$1" -v until="$2" '
    function field(name) {
      if (!match($0, "\"" name "\":\"[^\"]*\"")) return ""
      return substr($0, RSTART + length(name) + 4, RLENGTH - length(name) - 5)
    }
    function wrote(by) {
      if (turns++ && by != model) mixed = 1
      model = by
    }
    { at = field("timestamp") }
    at == "" || at > until { next }
    kind == "codex" && index($0, "\"type\":\"turn_context\"") { turn = field("model"); next }
    !index($0, id) { next }
    kind == "codex" { if (index($0, "_call\"")) wrote(turn); next }
    index($0, "\"type\":\"assistant\"") { wrote(field("model")) }
    END { print mixed ? "" : model }'
  shift 2
done
"#;

/// The agent that leads a project, as kitchen's full status describes it.
pub(super) struct Lead {
    pub backend: String,
    pub transcript: String,
    pub session: String,
}

/// A model's name as a log gives it; none for anything else, such as the `<synthetic>` of a line
/// the runtime wrote itself.
fn name(line: &str) -> Option<&str> {
    let ok = |c: char| c.is_ascii_alphanumeric() || "-_.:/[]@".contains(c);
    (!line.is_empty() && line.len() <= 80 && line.chars().all(ok)).then_some(line)
}

/// The Concierge's replies in `events` recorded since `after` with no model noted yet, as (message,
/// file, when), the newest first.
fn unnamed(events: &[Event], project: &str, after: u64) -> Vec<(String, String, u64)> {
    let mut asked = HashSet::new();
    let mut named = HashSet::new();
    for e in events {
        match e {
            Event::Sent {
                id, to, cook: None, ..
            } if to == project => {
                asked.insert(id.as_str());
            }
            Event::Model { id, file, .. } => {
                named.insert((id.as_str(), file.as_str()));
            }
            _ => {}
        }
    }
    let replies = events.iter().rev().filter_map(|e| match e {
        // `from`: another agent's answer, passed on.
        Event::Reply {
            id,
            at,
            file,
            text,
            from: None,
            ..
        } if *at >= after
            && asked.contains(id.as_str())
            && !named.contains(&(id.as_str(), file.as_str()))
            && !text.starts_with(front_desk::RECEIPT) =>
        {
            Some((id.clone(), file.clone(), *at))
        }
        _ => None,
    });
    replies.take(AT_ONCE).collect()
}

/// The script that finds the models of `replies`, with kitchen's folder at `root` when given.
fn script(lead: &Lead, replies: &[(String, String, u64)], root: Option<&Path>) -> String {
    let mut args: Vec<String> = [&lead.backend, &lead.transcript, &lead.session]
        .map(|a| sh_quote(a))
        .into();
    for (id, _, at) in replies {
        args.push(sh_quote(id));
        args.push(sh_quote(&crate::project_tasks::utc(*at)));
    }
    let root = root.map_or(String::new(), |r| {
        format!("KITCHEN_HOME={}\n", sh_quote(&r.to_string_lossy()))
    });
    format!("{root}set -- {}\n{SCRIPT}", args.join(" "))
}

impl Threads {
    /// Looks up the models of `thread`'s recent replies, once for each read of its activity. Only
    /// for the background read: another Mac can take a while to answer, and no reply waits on this.
    pub(super) fn name_models(&self, bridge: &KitchenBridge, thread: &str) {
        let lead = {
            let mut leads = self.leads.lock().unwrap_or_else(|e| e.into_inner());
            leads.remove(thread)
        };
        let Some(lead) = lead else { return };
        let noted = (bridge.store().get_project(thread))
            .map_err(BridgeError::from)
            .and_then(|project| self.note_models(bridge, &project, &lead));
        // A reply whose model can't be read only goes without its label.
        if let Err(e) = noted {
            crate::applog::write(&format!(
                "which model wrote {thread}'s replies not read: {}",
                activity::error_kind(&e)
            ));
        }
    }

    /// Notes in `project`'s thread which model wrote each recent reply of its Concierge, `lead`.
    fn note_models(&self, bridge: &KitchenBridge, project: &Project, lead: &Lead) -> Result<()> {
        let codex = lead.backend == "codex";
        let plain = |c: char| c.is_ascii_alphanumeric() || c == '-';
        if !(lead.backend == "claude" || codex && lead.session.chars().all(plain))
            || (if codex {
                &lead.session
            } else {
                &lead.transcript
            })
            .is_empty()
        {
            return Ok(());
        }
        let after = now_ms().saturating_sub(LOOK_FOR_MS);
        let replies = unnamed(&self.load(&project.id)?, &project.id, after);
        if replies.is_empty() {
            return Ok(());
        }
        // This Mac's scripts run without Yoke's own `KITCHEN_` variables.
        let root = (project.kitchen.host == crate::store::LOCAL && !cfg!(test))
            .then(crate::account_launch::kitchen_root);
        let script = script(lead, &replies, root.as_deref());
        let out = bridge.run_script(&project.kitchen.host, &script)?;
        let fresh: Vec<Event> = (replies.into_iter().zip(out.stdout.lines()))
            .filter_map(|((id, file, at), line)| {
                let model = name(line)?.to_string();
                Some(Event::Model {
                    id,
                    at,
                    file,
                    model,
                })
            })
            .collect();
        if fresh.is_empty() {
            return Ok(());
        }
        self.add_models(&project.id, after, fresh)
    }

    /// Adds `found` to `thread`, but for those another read named meanwhile.
    fn add_models(&self, thread: &str, after: u64, found: Vec<Event>) -> Result<()> {
        let _write = self.write.lock().unwrap_or_else(|e| e.into_inner());
        let left = unnamed(&self.load(thread)?, thread, after);
        let fresh: Vec<Event> = (found.into_iter())
            .filter(|e| {
                matches!(e, Event::Model { id, file, .. }
                    if left.iter().any(|(i, f, _)| i == id && f == file))
            })
            .collect();
        self.append(thread, &fresh)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use crate::store::LOCAL;

    const OPUS: &str = "claude-opus-5-5";
    const FABLE: &str = "claude-fable-5-2";

    /// A line of a Claude session: `what` the agent wrote, at `at`, on `model`.
    fn claude(at: u64, model: &str, what: &str) -> String {
        let input = serde_json::json!({ "command": what });
        format!(
            r#"{{"parentUuid":"u","message":{{"model":"{model}","role":"assistant","content":[{{"type":"tool_use","name":"Bash","input":{input}}}]}},"type":"assistant","timestamp":"{}"}}"#,
            crate::project_tasks::utc(at)
        )
    }

    /// A line of a Codex session.
    fn codex(at: u64, kind: &str, payload: serde_json::Value) -> String {
        format!(
            r#"{{"timestamp":"{}","type":"{kind}","payload":{payload}}}"#,
            crate::project_tasks::utc(at)
        )
    }

    fn asked(id: &str, at: u64, to: &str, cook: Option<&str>) -> Event {
        let mut e = serde_json::json!({
            "type": "sent", "id": id, "at": at, "text": "hi", "to": to, "label": "C"
        });
        if let Some(cook) = cook {
            e["cook"] = cook.into();
        }
        serde_json::from_value(e).unwrap()
    }

    fn answered(id: &str, at: u64) -> Event {
        Event::Reply {
            id: id.into(),
            at,
            file: format!("{id}.md"),
            seq: None,
            is_final: true,
            text: "Done.".into(),
            from: None,
        }
    }

    /// The models noted once a swarm led by `lead` was read, by message.
    fn noted(rig: &Rig, p: &Project, events: &[Event]) -> Vec<(String, String)> {
        let t = Threads::new(rig.bridge.store().dir());
        t.append(&p.id, events).unwrap();
        for _ in 0..2 {
            // A second read finds the models noted and adds nothing.
            t.local_read_due();
            t.poll_with_activity(&rig.bridge, &p.id, None, &|| false)
                .unwrap();
            assert!(t.leads.lock().unwrap().contains_key(&p.id));
            t.poll_every_activity(&rig.bridge, &p.id, &|| false);
        }
        let events = t.load(&p.id).unwrap();
        events
            .into_iter()
            .filter_map(|e| match e {
                Event::Model { id, model, .. } => Some((id, model)),
                _ => None,
            })
            .collect()
    }

    fn led_by(lead: serde_json::Value) -> Rig {
        let mut agent = serde_json::json!({"name": "sous", "execution": "e", "ready": true});
        for (k, v) in lead.as_object().unwrap() {
            agent[k] = v.clone();
        }
        Rig::with_status(
            &serde_json::json!({"kitchen_id": "K", "cursor": "c.1", "tickets": [], "reports": [],
                "agents": [{ "agent": agent }]})
            .to_string(),
        )
    }

    #[test]
    fn a_reply_is_named_by_the_model_of_the_turn_that_wrote_it() {
        let log = tempfile::NamedTempFile::new().unwrap();
        let rig = led_by(serde_json::json!({
            "backend": "claude", "model": null, "session": "s", "transcript": log.path()
        }));
        let p = rig.project(LOCAL, "local", "/");
        let now = now_ms();
        let at = now - 60_000;
        let lines = [
            r#"{"type":"user","message":{"role":"user","content":"msg-01OLD"},"timestamp":"2026-01-01T00:00:00Z"}"#.to_string(),
            claude(at - 9_000, FABLE, "cat > ~/.yoke/replies/01FIRST.md"),
            claude(at - 6_000, OPUS, r#"id=01SECOND; echo "model":"no" > "$d/$id.md""#),
            // The same Concierge, later and on another model, looks back at the first message.
            claude(at + 30_000, OPUS, "grep msg-01FIRST notes.md"),
            // A line the runtime wrote itself.
            claude(at - 5_000, "<synthetic>", "01THIRD"),
        ];
        std::fs::write(log.path(), lines.join("\n") + "\n").unwrap();
        let events = [
            asked("01FIRST", at - 20_000, &p.id, None),
            asked("01SECOND", at - 20_000, &p.id, None),
            asked("01THIRD", at - 20_000, &p.id, None),
            asked("01NEVER", at - 20_000, &p.id, None),
            answered("01FIRST", at),
            answered("01SECOND", at),
            answered("01THIRD", at),
            answered("01NEVER", at),
        ];
        let mut got = noted(&rig, &p, &events);
        got.sort();
        assert_eq!(
            got,
            [
                ("01FIRST".to_string(), FABLE.to_string()),
                ("01SECOND".to_string(), OPUS.to_string()),
            ]
        );
    }

    #[test]
    fn replies_to_one_message_by_different_models_go_unnamed() {
        let log = tempfile::NamedTempFile::new().unwrap();
        let rig = led_by(serde_json::json!({
            "backend": "claude", "session": "s", "transcript": log.path()
        }));
        let p = rig.project(LOCAL, "local", "/");
        let at = now_ms() - 60_000;
        let lines = [
            claude(at - 9_000, FABLE, "cat > ~/.yoke/replies/01MIXED.1.md"),
            claude(at - 8_000, OPUS, "cat > ~/.yoke/replies/01MIXED.md"),
            claude(at - 7_000, OPUS, "cat > ~/.yoke/replies/01SAME.1.md"),
            claude(at - 6_000, OPUS, "cat > ~/.yoke/replies/01SAME.md"),
        ];
        std::fs::write(log.path(), lines.join("\n") + "\n").unwrap();
        // A progress note is recorded together with the final reply when one read finds both.
        let progress = |id: &str| Event::Reply {
            id: id.into(),
            at,
            file: format!("{id}.1.md"),
            seq: Some(1),
            is_final: false,
            text: "Checking.".into(),
            from: None,
        };
        let events = [
            asked("01MIXED", at - 20_000, &p.id, None),
            asked("01SAME", at - 20_000, &p.id, None),
            progress("01MIXED"),
            answered("01MIXED", at),
            progress("01SAME"),
            answered("01SAME", at),
        ];
        let same = ("01SAME".to_string(), OPUS.to_string());
        assert_eq!(noted(&rig, &p, &events), [same.clone(), same]);
    }

    #[test]
    fn a_codex_reply_is_named_by_the_model_its_turn_began_with() {
        let session = "01a2b2a6-aeae-7321";
        let rig = led_by(serde_json::json!({"backend": "codex", "session": session}));
        let p = rig.project(LOCAL, "local", "/");
        let at = now_ms() - 60_000;
        let dir = rig.dir.path().join(".codex/sessions/2026/12/26");
        std::fs::create_dir_all(&dir).unwrap();
        let call = |id: &str| serde_json::json!({"type": "custom_tool_call", "input": format!("> replies/{id}.md")});
        let turn = |model: &str| serde_json::json!({"cwd": "/", "model": model});
        let lines = [
            codex(at - 9_000, "turn_context", turn("gpt-6.1-sol")),
            codex(at - 8_000, "response_item", call("01ONE")),
            codex(at - 8_000, "response_item", call("01BOTH.1")),
            codex(at - 7_000, "turn_context", turn("gpt-6.1-luna")),
            codex(at - 7_000, "response_item", call("01BOTH")),
            // Only what it was sent: the message that asks, not the agent's own answer.
            codex(
                at - 6_000,
                "response_item",
                serde_json::json!({"type": "message", "role": "user", "content": "msg-01TWO msg-01ONE"}),
            ),
        ];
        std::fs::write(
            dir.join(format!("rollout-2026-12-26T05-59-57-{session}.jsonl")),
            lines.join("\n") + "\n",
        )
        .unwrap();
        let events = [
            asked("01ONE", at - 20_000, &p.id, None),
            asked("01TWO", at - 20_000, &p.id, None),
            asked("01BOTH", at - 20_000, &p.id, None),
            answered("01ONE", at),
            answered("01TWO", at),
            answered("01BOTH", at),
        ];
        let sol = [("01ONE".to_string(), "gpt-6.1-sol".to_string())];
        assert_eq!(noted(&rig, &p, &events), sol);

        // The same session in the folder of a saved account.
        let other = rig.project(LOCAL, "local", "/");
        let account = rig.dir.path().join("an account");
        std::fs::create_dir_all(&account).unwrap();
        std::fs::rename(
            rig.dir.path().join(".codex/sessions"),
            account.join("sessions"),
        )
        .unwrap();
        std::fs::create_dir_all(rig.dir.path().join(".kitchen")).unwrap();
        let accounts = serde_json::json!({"accounts": {"a": {"codex_home": account}}});
        std::fs::write(
            rig.dir.path().join(".kitchen/kitchen.json"),
            serde_json::to_string_pretty(&accounts).unwrap(),
        )
        .unwrap();
        let events = [
            asked("01ONE", at - 20_000, &other.id, None),
            answered("01ONE", at),
        ];
        assert_eq!(noted(&rig, &other, &events), sol);
    }

    #[test]
    fn a_saved_account_is_found_in_a_custom_kitchen_folder() {
        let rig = Rig::new();
        let dir = rig.dir.path();
        let (account, root) = (dir.join("account"), dir.join("a root"));
        std::fs::create_dir_all(account.join("sessions")).unwrap();
        std::fs::create_dir_all(&root).unwrap();
        let turn = codex(
            1_000,
            "turn_context",
            serde_json::json!({"model": "gpt-6.1-sol"}),
        );
        let call = codex(
            2_000,
            "response_item",
            serde_json::json!({"type": "function_call", "arguments": "01ONE"}),
        );
        std::fs::write(
            account.join("sessions/rollout-1-s1.jsonl"),
            format!("{turn}\n{call}\n"),
        )
        .unwrap();
        let accounts = serde_json::json!({"accounts": {"a": {"codex_home": account}}});
        std::fs::write(root.join("kitchen.json"), accounts.to_string()).unwrap();
        let lead = Lead {
            backend: "codex".into(),
            transcript: String::new(),
            session: "s1".into(),
        };
        let replies = [("01ONE".to_string(), "01ONE.md".to_string(), 3_000)];
        let found = |root| {
            let out = rig.bridge.run_script(LOCAL, &script(&lead, &replies, root));
            out.unwrap().stdout
        };
        assert_eq!(found(Some(root.as_path())), "gpt-6.1-sol\n");
        assert_eq!(found(Some(dir)), "", "no account is named there");
    }

    #[test]
    fn a_reply_another_read_named_meanwhile_isnt_named_twice() {
        let dir = tempfile::tempdir().unwrap();
        let t = Threads::new(dir.path());
        let model = |id: &str| Event::Model {
            id: id.into(),
            at: 5,
            file: format!("{id}.md"),
            model: OPUS.into(),
        };
        t.append(
            "P",
            &[
                asked("A", 1, "P", None),
                asked("B", 1, "P", None),
                answered("A", 5),
                answered("B", 5),
                model("A"),
            ],
        )
        .unwrap();
        t.add_models("P", 0, vec![model("A"), model("B")]).unwrap();
        let events = t.load("P").unwrap();
        assert_eq!(events[4..], [model("A"), model("B")]);
    }

    #[test]
    fn a_poll_for_replies_never_waits_for_a_models_name() {
        let log = tempfile::NamedTempFile::new().unwrap();
        let rig = led_by(serde_json::json!({
            "backend": "claude", "session": "s", "transcript": log.path()
        }));
        let p = rig.project(LOCAL, "local", "/");
        let at = now_ms() - 60_000;
        std::fs::write(log.path(), claude(at, OPUS, "01ONE") + "\n").unwrap();
        let t = Threads::new(rig.bridge.store().dir());
        t.append(
            &p.id,
            &[asked("01ONE", at, &p.id, None), answered("01ONE", at)],
        )
        .unwrap();
        let models = || {
            let events = t.load(&p.id).unwrap();
            let named = events.iter().filter(|e| matches!(e, Event::Model { .. }));
            named.count()
        };
        t.poll_with_activity(&rig.bridge, &p.id, None, &|| false)
            .unwrap();
        assert_eq!(models(), 0);
        // The background read looks it up from what that poll read.
        t.poll_every_activity(&rig.bridge, &p.id, &|| false);
        assert_eq!(models(), 1);
    }

    #[test]
    fn only_the_concierges_own_recent_replies_are_looked_up() {
        let mut passed_on = answered("HELPED", 90);
        if let Event::Reply { from, .. } = &mut passed_on {
            *from = Some("Otter".into());
        }
        let events = [
            asked("MINE", 1, "P", None),
            asked("COOKS", 1, "P", Some("otter")),
            asked("OTHERS", 1, "Q", None),
            asked("HELPED", 1, "P", None),
            asked("OLD", 1, "P", None),
            asked("NAMED", 1, "P", None),
            answered("OLD", 49),
            answered("MINE", 90),
            answered("COOKS", 90),
            answered("OTHERS", 90),
            passed_on,
            answered("NAMED", 90),
            Event::Model {
                id: "NAMED".into(),
                at: 90,
                file: "NAMED.md".into(),
                model: OPUS.into(),
            },
        ];
        assert_eq!(
            unnamed(&events, "P", 50),
            [("MINE".to_string(), "MINE.md".to_string(), 90)]
        );
    }

    #[test]
    fn a_models_name_goes_where_its_reply_does() {
        let e = Event::Model {
            id: "a".into(),
            at: 1,
            file: "a.md".into(),
            model: OPUS.into(),
        };
        assert!(!stays_on_this_mac(&e));
        assert!(!host_only(&e, &HashSet::new()));
        assert!(host_only(&e, &HashSet::from(["a"])), "an iMessage's stays");
        assert_eq!(about_message(&e), Some("a"));
        assert_eq!(
            serde_json::to_value(&e).unwrap(),
            serde_json::json!({"type": "model", "id": "a", "at": 1, "file": "a.md", "model": "claude-opus-5-5"})
        );
    }
}
