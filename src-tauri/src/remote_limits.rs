//! How much of its limits each Claude agent on another Mac has used, as that Mac's kitchen reports
//! it, for this Mac's own window alone (Settings > Accounts > Agents). `kitchen_status` adds it to
//! what the window gets; the status a room or the phone is sent is made without it.

use crate::accounts::{claude_windows, Window};
use crate::bridge::KitchenStatus;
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

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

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
}
