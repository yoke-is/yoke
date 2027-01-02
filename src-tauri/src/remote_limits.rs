//! How much of its limits each agent on another Mac has used, for this Mac's own window alone
//! (Settings > Accounts > Agents). A Claude agent's is what that Mac's kitchen reports:
//! `kitchen_status` adds it to what the window gets, and the status a room or the phone is sent is
//! made without it. Kitchen reports none for a Codex agent, so [`codex`] reads the log its login
//! keeps on that Mac, only when the window asks.

use crate::accounts::{claude_windows, codex_line_meter, Meter, Window};
use crate::bridge::{BridgeError, KitchenBridge, KitchenStatus, Result};
use crate::store::Project;
use std::collections::BTreeMap;
use std::sync::Mutex;

/// Each agent's last reading, by project and name, and the account it was made on.
type Seen = BTreeMap<(String, String), (Option<String>, Vec<Window>)>;
static SEEN: Mutex<Seen> = Mutex::new(BTreeMap::new());

/// Each agent's windows. Kitchen names an agent's new account as soon as a move is asked for, while
/// the agent still reports its old one until it restarts there. So a reading that shares a reset
/// time with the last one is still of that one's account, and is left out under another.
pub fn read(p: &Project, st: &KitchenStatus) -> BTreeMap<String, Vec<Window>> {
    let mut seen = SEEN.lock().unwrap_or_else(|e| e.into_inner());
    let mut out = BTreeMap::new();
    for a in st.agents.iter().filter(|_| !p.is_local()) {
        let windows = (a.rate_limits.as_ref()).map_or(Vec::new(), claude_windows);
        // An empty one says nothing of either account, so the last one with windows is kept.
        if windows.is_empty() {
            continue;
        }
        let (account, last) = seen.entry((p.id.clone(), a.name.clone())).or_default();
        let same = |w: &Window| last.iter().any(|l| l.resets_at == w.resets_at);
        if *account == a.kitchen_account || !windows.iter().any(same) {
            account.clone_from(&a.kitchen_account);
            out.insert(a.name.clone(), windows.clone());
        }
        *last = windows;
    }
    out
}

pub fn stamp(limits: &BTreeMap<String, Vec<Window>>, status: &mut serde_json::Value) {
    for a in status["agents"].as_array_mut().into_iter().flatten() {
        if let Some(windows) = a["name"].as_str().and_then(|n| limits.get(n)) {
            a["limits"] = serde_json::json!(windows);
        }
    }
}

/// `codex_homes`: the folder of a Mac's usual Codex login, then of each its `kitchen.json` names.
pub(crate) const CODEX_HOMES: &str = r#"codex_homes() {
  printf '%s\n' "${CODEX_HOME:-$HOME/.codex}"
  grep -o '"codex_home": *"[^"]*"' "${KITCHEN_HOME:-$HOME/.kitchen}/kitchen.json" 2>/dev/null |
    sed 's/^"codex_home": *"//; s/"$//'
}
"#;

/// After [`CODEX_HOMES`]: prints `home FOLDER` for each login, followed by the last line with its
/// limits in each of the logs written to most recently, if any; then `kitchen.json` and that file,
/// which says whose folder each is. The limits are the login's, so any of its sessions will do.
/// Every window is a week or shorter: an older log's have all reset. Only the end of a log is read,
/// and of its lines only the token counts, which hold no messages.
const CODEX: &str = r#"LC_ALL=C; export LC_ALL
codex_homes | while IFS= read -r home; do
  printf 'home %s\n' "$home"
  find "$home/sessions/" -type f -name 'rollout-*.jsonl' -mtime -8 -exec ls -t {} + 2>/dev/null |
    head -n 5 | while IFS= read -r log; do
    tail -c 262144 "$log" | grep -F '"type":"token_count"' |
      grep '"rate_limits":{.*"window_minutes":[0-9]' | tail -n 1
  done
done
echo kitchen.json
cat "${KITCHEN_HOME:-$HOME/.kitchen}/kitchen.json" 2>/dev/null || true
"#;

/// Each Codex agent of `p`, on another Mac, with its login's limits as last logged there. An agent
/// whose login has logged none lately, or isn't in that Mac's `kitchen.json`, is left out.
pub fn codex(b: &KitchenBridge, p: &Project) -> Result<BTreeMap<String, Meter>> {
    let host = &p.kitchen.host;
    if p.is_local() {
        return Ok(BTreeMap::new());
    }
    let mut agents = b.status(p)?.agents;
    agents.retain(|a| a.backend.as_deref() == Some("codex"));
    if agents.is_empty() {
        return Ok(BTreeMap::new());
    }
    let out = b.run_script(host, &format!("{CODEX_HOMES}{CODEX}"))?;
    if !out.success() {
        return Err(BridgeError::Failed(format!(
            "reading Codex limits on {host}: {}",
            out.stderr.trim()
        )));
    }
    let (logged, config) = (out.stdout.split_once("\nkitchen.json\n"))
        .ok_or_else(|| BridgeError::Parse(format!("Codex limits on {host}")))?;
    let config: serde_json::Value = serde_json::from_str(config).unwrap_or_default();
    // The usual login's folder comes first.
    let mut homes: Vec<(&str, Option<Meter>)> = Vec::new();
    for line in logged.lines() {
        if let Some(home) = line.strip_prefix("home ") {
            homes.push((home, None));
        } else if let Some((_, meter)) = homes.last_mut() {
            // Another session's log can be written to later and still hold an older count.
            let logged = logged_meter(line);
            if logged.as_ref().map(|m| m.as_of) > meter.as_ref().map(|m| m.as_of) {
                *meter = logged;
            }
        }
    }
    let of = |account: Option<&str>| {
        let home = match account {
            None => homes.first(),
            Some(name) => {
                let dir = config["accounts"][name]["codex_home"].as_str()?;
                homes.iter().find(|(home, _)| *home == dir)
            }
        };
        home?.1.clone()
    };
    Ok(agents
        .into_iter()
        .filter_map(|a| Some((a.name, of(a.kitchen_account.as_deref())?)))
        .collect())
}

fn logged_meter(line: &str) -> Option<Meter> {
    let v: serde_json::Value = serde_json::from_str(line).ok()?;
    let at = crate::front_facts::epoch_ms(v["timestamp"].as_str()?)?;
    codex_line_meter(&v, (at / 1000) as i64)
}

#[cfg(test)]
mod tests {
    use crate::bridge::tests::Rig;
    use serde_json::{json, Value};
    use std::path::Path;

    /// A token count as Codex logs it, at `at`.
    fn count(at: &str, used: u32) -> String {
        json!({"timestamp": at, "type": "event_msg", "payload": {"type": "token_count",
            "rate_limits": {"primary": {"used_percent": used, "window_minutes": 10080,
                "resets_at": 1_999_000_000}, "secondary": null, "plan_type": "pro"}}})
        .to_string()
    }

    /// A session log in the login folder `home`, last written `age` seconds ago.
    fn log(home: &Path, day: &str, lines: &[String], age: u64) {
        let dir = home.join("sessions").join(day);
        std::fs::create_dir_all(&dir).unwrap();
        let file = std::fs::File::create(dir.join("rollout-a.jsonl")).unwrap();
        std::io::Write::write_all(&mut &file, (lines.join("\n") + "\n").as_bytes()).unwrap();
        let when = std::time::SystemTime::now() - std::time::Duration::from_secs(age);
        file.set_modified(when).unwrap();
    }

    #[test]
    fn a_codex_agent_on_another_mac_gets_its_own_logins_newest_logged_limits() {
        let agent = |name: &str, backend: &str, account: Value| json!({"name": name, "backend": backend, "account": account});
        let rig = Rig::with_status(
            &json!({"agents": [agent("usual", "codex", Value::Null), agent("saved", "codex", json!("work")),
                agent("quiet", "codex", json!("new")), agent("lost", "codex", json!("gone")),
                agent("ada", "claude", Value::Null)]})
            .to_string(),
        );
        let mac = rig.dir.path();
        let (work, new) = (mac.join("a login"), mac.join("new"));
        std::fs::create_dir_all(mac.join(".kitchen")).unwrap();
        let config = json!({"accounts": {"claude": {"launcher": ["/x"]},
            "work": {"codex_home": work}, "new": {"codex_home": new}}});
        std::fs::write(mac.join(".kitchen/kitchen.json"), config.to_string()).unwrap();
        // A session begun days ago has the newest count, though its last lines hold none and
        // another's log was written to since.
        let said = json!({"timestamp": "2026-12-28T19:00:00Z", "type": "response_item",
            "payload": {"type": "message", "content": count("2026-12-28T19:00:00Z", 99)}});
        let none = json!({"timestamp": "2026-12-28T19:00:01Z",
            "payload": {"type": "token_count", "rate_limits": null}});
        let busy = [
            count("2026-12-28T18:00:00Z", 20),
            count("2026-12-28T18:30:00.575Z", 21),
            said.to_string(),
            none.to_string(),
        ];
        log(&mac.join(".codex"), "2026/12/20", &busy, 60);
        log(
            &mac.join(".codex"),
            "2026/12/27",
            &[count("2026-12-27T10:00:00Z", 9)],
            30,
        );
        log(
            &work,
            "2026/12/28",
            &[count("2026-12-28T12:00:00Z", 64)],
            60,
        );
        // Every window in this one has reset.
        log(
            &new,
            "2026/12/01",
            &[count("2026-12-01T12:00:00Z", 88)],
            10 * 86_400,
        );

        let p = rig.project("box", "chef", "/work/chef");
        let got = super::codex(&rig.bridge, &p).unwrap();
        let used: Vec<_> = (got.iter())
            .map(|(name, m)| (name.as_str(), m.windows[0].used_percent, m.as_of))
            .collect();
        assert_eq!(
            used,
            [
                ("saved", 64.0, 1_798_459_200),
                ("usual", 21.0, 1_798_482_600)
            ]
        );
        let w = &got["usual"].windows[0];
        assert_eq!((w.name.as_str(), w.resets_at), ("7d", 1_999_000_000));
    }

    #[test]
    fn a_mac_with_no_codex_logs_or_kitchen_json_has_no_limits_and_one_offline_is_an_error() {
        let status = json!({"agents": [{"name": "cy", "backend": "codex"}]}).to_string();
        let rig = Rig::with_status(&status);
        let p = rig.project("box", "chef", "/work/chef");
        assert!(super::codex(&rig.bridge, &p).unwrap().is_empty());
        rig.add_host("down");
        let down = rig.project("down", "chef", "/work/chef");
        assert!(super::codex(&rig.bridge, &down).is_err());
        // This Mac's agents show their account's own meter: nothing is read.
        let before = rig.calls().len();
        let here = rig.project("local", "chef", "/work/chef");
        assert!(super::codex(&rig.bridge, &here).unwrap().is_empty());
        assert_eq!(rig.calls().len(), before);
    }

    /// The first limit the window gets of an agent `host`'s kitchen lists as each of `rows` in turn.
    fn shown<const N: usize>(host: &str, rows: [Value; N]) -> [Value; N] {
        let rig = crate::bridge::tests::Rig::new();
        let p = rig.project(host, "chef", "/work/chef");
        rows.map(|mut row| {
            row["name"] = "eng".into();
            let st = crate::bridge::parse_status(&json!({ "agents": [row] }).to_string()).unwrap();
            let mut v = json!({ "agents": st.agents });
            super::stamp(&super::read(&p, &st), &mut v);
            json!(v.pointer("/agents/0/limits/0"))
        })
    }

    fn on(account: &str, used: i64, resets_at: i64) -> Value {
        let week = json!({"used_percentage": used, "resets_at": resets_at});
        json!({"account": account, "rate_limits": {"seven_day": week}})
    }

    #[test]
    fn the_window_gets_another_macs_reading_and_nothing_where_there_is_none() {
        let want = json!({"name": "7d", "used_percent": 41.0, "resets_at": 900});
        assert_eq!(shown("box", [on("a", 41, 900)]), [want]);
        // This Mac's agents show their account's own meter.
        assert_eq!(shown("local", [on("a", 41, 900)]), [Value::Null]);
        // An older kitchen, an agent with no reply yet, and a window with a part missing.
        let partial = json!({"rate_limits": {"seven_day": {"used_percentage": 41}}});
        let rows = [json!({}), json!({"rate_limits": null}), partial];
        assert_eq!(shown("box", rows), [Value::Null, Value::Null, Value::Null]);
    }

    #[test]
    fn a_reading_made_on_an_earlier_account_isnt_shown_under_the_new_one() {
        // Moved, and still finishing its turn on the old account; then a reply on the new one.
        let rows = [
            on("a", 90, 900),
            on("b", 90, 900),
            on("b", 91, 900),
            on("b", 3, 1500),
        ];
        let used = shown("box", rows).map(|w| w["used_percent"].as_f64());
        assert_eq!(used, [Some(90.0), None, None, Some(3.0)]);
    }

    #[test]
    fn an_empty_reading_doesnt_hide_which_account_the_last_one_was_made_on() {
        let empty = |account: &str| json!({"account": account, "rate_limits": null});
        let rows = [
            (on("a", 90, 900), Some(90.0)),
            (empty("a"), None),
            // Moved, and still reporting the old account; then moved back before it restarted.
            (on("b", 90, 900), None),
            (empty("b"), None),
            (on("b", 91, 900), None),
            (on("a", 91, 900), Some(91.0)),
            (empty("b"), None),
            (on("b", 3, 1500), Some(3.0)),
        ];
        let want = rows.each_ref().map(|(_, used)| *used);
        let got = shown("box", rows.map(|(row, _)| row));
        assert_eq!(got.map(|w| w["used_percent"].as_f64()), want);
    }
}
