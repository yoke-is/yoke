//! The two schedules that keep a Mac's agents on the board's work, kept in each Mac's own swarm
//! so they run there whether or not Yoke is open:
//!
//! - `idle-check`, every 5 minutes: while the work order has a task and the Mac has room
//!   (`preamble::ROOM_OK`), each idle build agent gets a ticket with the claim command
//!   (`preamble::pull_next`), which claims the first task it can take and queues it to that agent.
//! - `backlog-drain`, every 30 minutes: while the work order has a task and the Mac has room, the
//!   Concierge gets one ticket with the counts and the held agents, to route what the claim leaves
//!   to it. It starts no agents: adding them is automatic staffing's, when the person turned it on.
//!
//! Both read only `bd` and the swarm's status, and exit 0 when they have news, since the swarm
//! pauses a command schedule after three failures in a row, and say nothing when the Mac has no
//! room, which a busy Mac would otherwise repeat every 5 minutes; a broken `bd`, `jq` or swarm exits 2,
//! so a check that can't run isn't silent. Worker setup adds them to a new worker's swarm, and the
//! Concierge's preamble keeps them on every Mac.

use crate::preamble::{pull_next, pull_order, ROOM_OK};
use crate::quote::sh_quote;

pub const IDLE_CHECK: &str = "idle-check";
pub const IDLE_EVERY: &str = "5m";
pub const DRAIN: &str = "backlog-drain";
pub const DRAIN_EVERY: &str = "30m";

/// An agent that can take a work-order task now, as automatic staffing counts one
/// (`autoscale::free`): a build agent, idle, holding and queued nothing, and not held.
const FREE: &str = r#"(.role // "") as $r | ($r == "cook" or $r == "eng" or $r == "") and (.name | test("^(reviewer|improver)") | not) and .state == "idle" and .active == null and (.queued // 0) == 0 and .blocked == null and .paused == null"#;

/// The idle check's script, calling the swarm through `kitchen` (the CLI with any flags that
/// pick the swarm), so a Mac with several swarms reads and tickets the one it was added to.
pub fn idle_check(kitchen: &str) -> String {
    format!(
        "order=$({order}) || exit 2; [ -n \"$order\" ] || exit 0; \
k=$({kitchen} status) || exit 2; \
idle=$(printf %s \"$k\" | jq -r '.agents[] | select({FREE}) | .name') || exit 2; \
[ -n \"$idle\" ] || exit 0; \
{ROOM_OK} >/dev/null || exit 0; \
n=$(printf '%s\\n' \"$order\" | grep -c .); p={pull}; \
for c in $idle; do {kitchen} ticket \"$c\" \"$(printf '%s\\n%s' \"Scheduled check from Yoke, not a person: the work order has $n tasks, this Mac has room and you are idle. Take your next task: run exactly the command below, give it 10 minutes, then work the task it claims. If it claims nothing, end your turn with a one-line report.\" \"$p\")\" || exit 2; done",
        order = pull_order(),
        pull = sh_quote(&pull_next()),
    )
}

/// The backlog drain's script, calling the swarm through `kitchen` as `idle_check` does.
pub fn drain_check(kitchen: &str) -> String {
    format!(
        "order=$({order}) || exit 2; [ -n \"$order\" ] || exit 0; \
k=$({kitchen} status) || exit 2; \
{ROOM_OK} >/dev/null || exit 0; \
lead=$(printf %s \"$k\" | jq -r 'first(.agents[] | select(.role == \"sous\") | .name) // empty') || exit 2; \
[ -n \"$lead\" ] || exit 0; \
free=$(printf %s \"$k\" | jq '[.agents[] | select({FREE})] | length') || exit 2; \
held=$(printf %s \"$k\" | jq -r '[.agents[] | select(.blocked != null or .paused != null or .state == \"blocked\" or .state == \"exited\") | .name] | if length == 0 then \"none\" else join(\", \") end') || exit 2; \
n=$(printf '%s\\n' \"$order\" | grep -c .); \
{kitchen} ticket \"$lead\" \"Scheduled backlog check from Yoke, not a person: the work order has $n tasks and this Mac has room. Idle agents: $free (the idle check gives each the claim command). Held agents: $held. Route what the claim leaves to you: unblock or re-ticket held agents, and do or assign tasks labelled needs-access. Start no new agents for this: automatic staffing adds them when the person turned it on.\" || exit 2",
        order = pull_order(),
    )
}

/// A command that keeps one schedule `name` running `run` every `every` with its output for
/// `to`, through `kitchen` (the swarm CLI, with any flags that pick the swarm). With that schedule
/// already in place it does nothing, so running it again never resets the timer, except that one
/// the swarm paused (after three failed runs, such as a tracker locked for a while) is resumed. A
/// schedule of that name that differs is removed and the new one added. A removal that fails stops
/// there, so its own error shows and no duplicate is added.
pub fn keep(kitchen: &str, name: &str, every: &str, to: &str, folder: &str, run: &str) -> String {
    let args = format!(
        "--arg name {} --arg when {} --arg run {}",
        sh_quote(name),
        sh_quote(&format!("every {every}")),
        sh_quote(run)
    );
    let same = "any(.[]; .name == $name and .when == $when and .command.run == $run)";
    let paused = "any(.[]; .name == $name and .when == $when and .command.run == $run and (.paused // false) != false)";
    let named = "any(.[]; .name == $name)";
    format!(
        "s=$({kitchen} schedule ls) && \
if printf %s \"$s\" | jq -e {args} '{same}' >/dev/null; then \
{{ ! printf %s \"$s\" | jq -e {args} '{paused}' >/dev/null || {kitchen} schedule resume {qname}; }}; \
else {{ ! printf %s \"$s\" | jq -e {args} '{named}' >/dev/null || {kitchen} schedule rm {qname}; }} && \
{kitchen} schedule add {qname} --every {qevery} --to {qto} --cwd {folder} --run {qrun}; fi",
        qname = sh_quote(name),
        qevery = sh_quote(every),
        qto = sh_quote(to),
        folder = sh_quote(folder),
        qrun = sh_quote(run),
    )
}

/// The command that keeps both schedules in the swarm `kitchen` names, for the project in
/// `folder`, sent to `lead`. `env` goes ahead of each check (a worker's PATH), or is empty.
pub fn keep_both(kitchen: &str, lead: &str, folder: &str, env: &str) -> String {
    format!(
        "{} && {}",
        keep(
            kitchen,
            IDLE_CHECK,
            IDLE_EVERY,
            lead,
            folder,
            &format!("{env}{}", idle_check(kitchen))
        ),
        keep(
            kitchen,
            DRAIN,
            DRAIN_EVERY,
            lead,
            folder,
            &format!("{env}{}", drain_check(kitchen))
        ),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs `script` under /bin/sh with stubs: `bd` answers the work order with `ready` (and
    /// fails when `broken` is "bd"), `kitchen status` prints `status` and each other kitchen call
    /// is printed, and sysctl, top and df report a Mac with room unless `busy`.
    fn run(script: &str, ready: &str, status: &str, broken: &str, busy: bool) -> (i32, String) {
        let idle = if busy { "5.0%" } else { "90.0%" };
        let bd = if broken == "bd" {
            "bd() { echo boom >&2; return 1; }".to_string()
        } else {
            format!(
                "bd() {{ case \"$1\" in list) echo '[]';; ready) printf '%s' '{ready}';; *) echo \"bd $*\";; esac; }}"
            )
        };
        let stubs = format!(
            "{bd}; sysctl() {{ echo 80; }}; \
top() {{ for _ in 1 2 3; do echo 'CPU usage: 5.0% user, 5.0% sys, {idle} idle'; done; }}; \
df() {{ echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'; echo '/dev/disk3s5 1 1 104857600 84% /'; }}; \
kitchen() {{ if [ \"$1\" = status ]; then printf '%s' '{status}'; else printf '<%s>' \"$@\"; echo; fi; }}"
        );
        let out = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(format!("{stubs}\n{script}"))
            .output()
            .unwrap();
        (
            out.status.code().unwrap(),
            String::from_utf8(out.stdout).unwrap() + &String::from_utf8(out.stderr).unwrap(),
        )
    }

    const READY: &str =
        r#"[{"id":"x-1","priority":1,"title":"First"},{"id":"x-2","priority":2,"title":"Second"}]"#;
    const STATUS: &str = r#"{"agents":[
        {"name":"sous","role":"sous","state":"idle","active":null,"queued":0},
        {"name":"birch","role":"cook","state":"idle","active":null,"queued":0},
        {"name":"moss","role":"cook","state":"busy","active":"t1","queued":0},
        {"name":"hazel","role":"cook","state":"idle","active":null,"queued":1},
        {"name":"reviewer3","role":"reviewer","state":"idle","active":null,"queued":0},
        {"name":"improver","role":"cook","state":"idle","active":null,"queued":0},
        {"name":"wren","role":"cook","state":"idle","active":null,"queued":0,"blocked":"held"},
        {"name":"ash","role":"","state":"idle","active":null,"queued":0}
    ]}"#;

    /// The ticket lines the stub printed, as (agent, text).
    fn tickets(out: &str) -> Vec<(String, String)> {
        out.split("<ticket><")
            .skip(1)
            .map(|t| {
                let (who, rest) = t.split_once("><").unwrap();
                (who.to_string(), rest.to_string())
            })
            .collect()
    }

    #[test]
    fn an_idle_agent_gets_the_claim_command_on_the_next_check() {
        let (code, out) = run(&idle_check("kitchen"), READY, STATUS, "", false);
        assert_eq!(code, 0, "{out}");
        let sent = tickets(&out);
        let who: Vec<&str> = sent.iter().map(|(w, _)| w.as_str()).collect();
        // Only idle build agents with nothing queued: not the Concierge, a busy or queued agent,
        // a reviewer, the improver or a held one.
        assert_eq!(who, ["birch", "ash"], "{out}");
        let text = &sent[0].1;
        assert!(text.starts_with("Scheduled check from Yoke, not a person: the work order has 2 tasks, this Mac has room and you are idle. Take your next task: run exactly the command below, give it 10 minutes, then work the task it claims. If it claims nothing, end your turn with a one-line report.\n"), "{text}");
        assert!(
            text.contains(&pull_next()),
            "the ticket carries the claim command as written"
        );
    }

    #[test]
    fn the_idle_check_sends_nothing_without_work_an_idle_agent_or_room() {
        assert_eq!(
            run(&idle_check("kitchen"), "[]", STATUS, "", false),
            (0, String::new())
        );
        let busy =
            r#"{"agents":[{"name":"moss","role":"cook","state":"busy","active":"t1","queued":0}]}"#;
        assert_eq!(
            run(&idle_check("kitchen"), READY, busy, "", false),
            (0, String::new())
        );
        // No room is quiet: the Concierge would otherwise hear it every 5 minutes.
        assert_eq!(
            run(&idle_check("kitchen"), READY, STATUS, "", true),
            (0, String::new())
        );
    }

    #[test]
    fn a_broken_tracker_fails_the_check_loudly() {
        assert_eq!(run(&idle_check("kitchen"), READY, STATUS, "bd", false).0, 2);
        assert_eq!(
            run(&drain_check("kitchen"), READY, STATUS, "bd", false).0,
            2
        );
    }

    #[test]
    fn the_drain_tells_the_concierge_what_waits() {
        let (code, out) = run(&drain_check("kitchen"), READY, STATUS, "", false);
        assert_eq!(code, 0, "{out}");
        assert_eq!(
            tickets(&out),
            [(
                "sous".to_string(),
                "Scheduled backlog check from Yoke, not a person: the work order has 2 tasks and this Mac has room. Idle agents: 2 (the idle check gives each the claim command). Held agents: wren. Route what the claim leaves to you: unblock or re-ticket held agents, and do or assign tasks labelled needs-access. Start no new agents for this: automatic staffing adds them when the person turned it on.>\n".to_string()
            )]
        );
        assert_eq!(
            run(&drain_check("kitchen"), "[]", STATUS, "", false),
            (0, String::new())
        );
        assert_eq!(
            run(&drain_check("kitchen"), READY, STATUS, "", true),
            (0, String::new())
        );
        let lone = r#"{"agents":[{"name":"birch","role":"cook","state":"idle","active":null,"queued":0}]}"#;
        assert_eq!(
            run(&drain_check("kitchen"), READY, lone, "", false),
            (0, String::new()),
            "a swarm with no Concierge has no one to tell"
        );
    }

    #[test]
    fn keeping_both_adds_each_once_and_leaves_a_current_one_alone() {
        let folder = "/work/it's here";
        // `schedule ls` answers `existing`; every other call is printed as one line.
        let calls_with = |existing: &str, rm_fails: bool| -> (bool, Vec<Vec<String>>) {
            let out = std::process::Command::new("/bin/sh")
                .arg("-c")
                .arg(format!(
                    "kitchen() {{ [ \"$1\" = --kitchen-id ] && shift 2; if [ \"$2\" = ls ]; then printf '%s' \"$EXISTING\"; else printf '%s\\0' \"$@\"; echo; [ \"$2\" != rm ] || [ -z \"$RM_FAILS\" ]; fi; }}; {}",
                    keep_both("kitchen --kitchen-id k1", "sous", folder, "")
                ))
                .env("EXISTING", existing)
                .env("RM_FAILS", if rm_fails { "1" } else { "" })
                .output()
                .unwrap();
            let lines = String::from_utf8(out.stdout)
                .unwrap()
                .lines()
                .map(|l| {
                    l.trim_end_matches('\0')
                        .split('\0')
                        .map(String::from)
                        .collect()
                })
                .collect();
            (out.status.success(), lines)
        };
        let calls = |existing: &str| {
            let (ok, lines) = calls_with(existing, false);
            assert!(ok, "{lines:?}");
            lines
        };
        let added = calls("[]");
        assert_eq!(added.len(), 2, "{added:?}");
        assert_eq!(
            added[0][..7],
            [
                "schedule",
                "add",
                "idle-check",
                "--every",
                "5m",
                "--to",
                "sous"
            ]
        );
        assert_eq!(
            added[1][..7],
            [
                "schedule",
                "add",
                "backlog-drain",
                "--every",
                "30m",
                "--to",
                "sous"
            ]
        );
        let after = |args: &[String], flag: &str| {
            args[args.iter().position(|a| a == flag).unwrap() + 1].clone()
        };
        assert_eq!(after(&added[0], "--cwd"), folder);
        assert_eq!(
            after(&added[0], "--run"),
            idle_check("kitchen --kitchen-id k1")
        );
        assert_eq!(
            after(&added[1], "--run"),
            drain_check("kitchen --kitchen-id k1")
        );
        let current = serde_json::json!([
            {"name": "idle-check", "when": "every 5m", "command": {"run": idle_check("kitchen --kitchen-id k1")}},
            {"name": "backlog-drain", "when": "every 30m", "command": {"run": drain_check("kitchen --kitchen-id k1")}},
        ]);
        assert!(calls(&current.to_string()).is_empty());
        // A schedule of that name running something else gives way.
        let older = serde_json::json!([
            {"name": "idle-check", "when": "every 5m", "command": {"run": "exit 1"}},
            {"name": "backlog-drain", "when": "every 30m", "command": {"run": drain_check("kitchen --kitchen-id k1")}},
        ]);
        let replaced = calls(&older.to_string());
        assert_eq!(replaced.len(), 2, "{replaced:?}");
        assert_eq!(replaced[0], ["schedule", "rm", "idle-check"]);
        assert_eq!(replaced[1][..3], ["schedule", "add", "idle-check"]);
        // A removal that fails adds nothing beside the old one.
        let (ok, failed) = calls_with(&older.to_string(), true);
        assert!(!ok);
        assert_eq!(failed, [["schedule", "rm", "idle-check"]]);
        // One the swarm paused after failed runs is resumed, not left paused for good.
        let paused = serde_json::json!([
            {"name": "idle-check", "when": "every 5m", "paused": "3 failures", "command": {"run": idle_check("kitchen --kitchen-id k1")}},
            {"name": "backlog-drain", "when": "every 30m", "paused": false, "command": {"run": drain_check("kitchen --kitchen-id k1")}},
        ]);
        assert_eq!(
            calls(&paused.to_string()),
            [["schedule", "resume", "idle-check"]]
        );
    }
}
