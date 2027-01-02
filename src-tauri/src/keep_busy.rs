//! The two schedules that keep a Mac's agents on the board's work, kept in each Mac's own swarm
//! so they run there whether or not Yoke is open:
//!
//! - `idle-check`, every 5 minutes: while the work order has a task the Mac has room for
//!   (`preamble::ROOM_ANY` and `FITS`, as the claim itself goes by), each idle build agent gets a
//!   ticket with the claim command (`PULL_LINE`), which claims the first task it can take and
//!   queues it to that agent.
//! - `backlog-drain`, every 30 minutes: while the work order has a task the Mac has room for, the
//!   Concierge gets one ticket with the counts and the held agents, to route what the claim leaves
//!   to it. It starts no agents: adding them is automatic staffing's, when the person turned it on.
//!
//! Both read only `bd` and the swarm's status, and exit 0 when they have news, since the swarm
//! pauses a command schedule after three failures in a row, and say nothing when the Mac has no
//! room, which a busy Mac would otherwise repeat every 5 minutes; a broken `bd`, `jq` or swarm exits 2,
//! so a check that can't run isn't silent. Yoke writes them as scripts to each agent Mac
//! (`install`); worker setup adds them to a new worker's swarm, and the Concierge's preamble keeps
//! them on every Mac with one short command (`keep_line`).

use crate::preamble::{pull_next, pull_order, ROOM_OK};
use crate::quote::sh_quote;
use crate::reserved::LIST;

pub const IDLE_CHECK: &str = "idle-check";
pub const IDLE_EVERY: &str = "5m";
pub const DRAIN: &str = "backlog-drain";
pub const DRAIN_EVERY: &str = "30m";

/// An agent that can take a work-order task now, as automatic staffing counts one
/// (`autoscale::free`): a build agent, idle, holding and queued nothing, and not held.
const FREE: &str = r#"(.role // "") as $r | ($r == "cook" or $r == "eng" or $r == "") and (.name | test("^(reviewer|improver)") | not) and .state == "idle" and .active == null and (.queued // 0) == 0 and .blocked == null and .paused == null"#;

/// The agents in the swarm's status that shared work can go to: each but those reserved for one
/// person (`crate::reserved`), whose listing is `$held`.
const SHARED: &str = r#"(.kitchen_id // "") as $swarm | .agents[] | select("\($swarm).\(.name)" as $me | $held | split("\n") | index($me) | not)"#;

/// The idle check's script, calling the swarm through `kitchen` (the CLI with any flags that
/// pick the swarm), so a Mac with several swarms reads and tickets the one it was added to.
pub fn idle_check(kitchen: &str) -> String {
    use crate::preamble::{FITS, ROOM_ANY};
    format!(
        "order=$({order}) || exit 2; [ -n \"$order\" ] || exit 0; \
k=$({kitchen} status) || exit 2; \
held=$({LIST}) || exit 2; \
idle=$(printf %s \"$k\" | jq -r --arg held \"$held\" '{SHARED} | select({FREE}) | .name') || exit 2; \
[ -n \"$idle\" ] || exit 0; \
room=$({ROOM_ANY}) || exit 0; order=$(printf '%s\\n' \"$order\" | {FITS}); [ -n \"$order\" ] || exit 0; \
n=$(printf '%s\\n' \"$order\" | grep -c .); p={pull}; \
for c in $idle; do {kitchen} ticket \"$c\" \"$(printf '%s\\n%s' \"Scheduled check from Yoke, not a person: the work order has $n tasks this Mac has room for, and you are idle. Take your next task: run exactly the command below, give it 10 minutes, then work the task it claims. If it claims nothing, end your turn with a one-line report.\" \"$p\")\" || exit 2; done",
        order = pull_order(),
        pull = sh_quote(PULL_LINE),
    )
}

/// The backlog drain's script, calling the swarm through `kitchen` as `idle_check` does.
pub fn drain_check(kitchen: &str) -> String {
    use crate::preamble::{FITS, ROOM_ANY};
    format!(
        "order=$({order}) || exit 2; [ -n \"$order\" ] || exit 0; \
k=$({kitchen} status) || exit 2; \
room=$({ROOM_ANY}) || exit 0; order=$(printf '%s\\n' \"$order\" | {FITS}); [ -n \"$order\" ] || exit 0; \
lead=$(printf %s \"$k\" | jq -r 'first(.agents[] | select(.role == \"sous\") | .name) // empty') || exit 2; \
[ -n \"$lead\" ] || exit 0; \
kept=$({LIST}) || exit 2; \
free=$(printf %s \"$k\" | jq --arg held \"$kept\" '[{SHARED} | select({FREE})] | length') || exit 2; \
held=$(printf %s \"$k\" | jq -r --arg held \"$kept\" '([.agents[].name] - [{SHARED} | .name]) as $kept | [{SHARED} | select(.blocked != null or .paused != null or .state == \"blocked\" or .state == \"exited\") | .name] | if length == 0 then \"none\" else join(\", \") end | if $kept == [] then . else . + \". Reserved for one person, so give them no work: \" + ($kept | join(\", \")) end') || exit 2; \
n=$(printf '%s\\n' \"$order\" | grep -c .); \
{kitchen} ticket \"$lead\" \"Scheduled backlog check from Yoke, not a person: the work order has $n tasks this Mac has room for. Idle agents: $free (the idle check gives each the claim command). Held agents: $held. Route what the claim leaves to you: unblock or re-ticket held agents, and do or assign tasks labelled needs-access, and give each support ticket (labelled ticket) to an agent that can answer it. Start no new agents for this: automatic staffing adds them when the person turned it on. {ahead}\" || exit 2",
        order = pull_order(),
        ahead = crate::waiting::ahead_in_script(),
    )
}

/// A command that keeps one schedule `name` running `run` every `every` from `folder`, with its
/// output for `to`, through `kitchen` (the swarm CLI, with any flags that pick the swarm). `to`,
/// `folder` and `run` are shell words, quoted by the caller. With that schedule already in place
/// it does nothing, so running it again never resets the timer, except that one the swarm paused
/// (after three failed runs, such as a tracker locked for a while) is resumed. A schedule of that
/// name that differs is removed and the new one added. A removal that fails stops there, so its
/// own error shows and no duplicate is added. Known limit: the folder isn't compared, since the
/// swarm may store it in another spelling, so a moved project keeps its old one.
pub fn keep(kitchen: &str, name: &str, every: &str, to: &str, folder: &str, run: &str) -> String {
    let args = format!(
        "--arg name {} --arg when {} --arg to {to} --arg run {run}",
        sh_quote(name),
        sh_quote(&format!("every {every}")),
    );
    let same = "any(.[]; .name == $name and .when == $when and .to == $to and .command.run == $run";
    format!(
        "s=$({kitchen} schedule ls) && \
if printf %s \"$s\" | jq -e {args} '{same})' >/dev/null; then \
{{ ! printf %s \"$s\" | jq -e {args} '{same} and (.paused // false) != false)' >/dev/null || {kitchen} schedule resume {qname}; }}; \
else {{ ! printf %s \"$s\" | jq -e {args} 'any(.[]; .name == $name)' >/dev/null || {kitchen} schedule rm {qname}; }} && \
{kitchen} schedule add {qname} --every {qevery} --to {to} --cwd {folder} --run {run}; fi",
        qname = sh_quote(name),
        qevery = sh_quote(every),
    )
}

/// Where Yoke keeps the scripts on each agent Mac.
const DIR: &str = "$HOME/.yoke/keep-busy";
/// The check a Concierge runs before starting an idle agent on a task by hand. Until `install` has
/// written the script it fails, as a Mac with no room does.
pub const ROOM_LINE: &str = "sh \"$HOME/.yoke/keep-busy/room.sh\"";

/// The command an agent runs to take its next task: `preamble::pull_next`, from the file `install`
/// writes it to.
pub const PULL_LINE: &str = "sh \"$HOME/.yoke/keep-busy/pull-next.sh\"";

/// What each script starts with: the worker's tools first on PATH (folders a Mac without them
/// simply lacks) and Homebrew's last, for a swarm started with a short PATH; `kitchen` as
/// the one named in `DIR/kitchen` when `install` wrote one and it is still there (the kitchen the
/// app runs on that Mac), or the build that serves this swarm where that one is Yoke's own
/// (`kitchen_builds`);
/// and `kc`, the swarm CLI for the swarm id given as argument `$at`, or the folder's own.
fn prelude(at: u8) -> String {
    format!(
        "{build}export PATH=\"$HOME/.local/share/yoke-worker/bin:$HOME/.local/share/yoke-worker/node/bin:$HOME/.local/bin:$PATH:/opt/homebrew/bin:/usr/local/bin\"\n\
yk=$(cat \"{DIR}/kitchen\" 2>/dev/null); {{ [ ! -f \"$yk\" ] || [ ! -x \"$yk\" ]; }} || kitchen() {{ \"$yk\" \"$@\"; }}\n\
id=${{{at}:-}}\n\
case \"$yk\" in */.yoke/kitchen/*|*/.local/share/yoke-worker/*) here=$id; \
[ -n \"$here\" ] || here=$(kitchen ls | jq -r --arg d \"$(pwd -P)\" '[.kitchens[] | select(.cwd == $d and .running) | .id] | if length == 1 then .[0] else empty end'); \
[ -z \"$here\" ] || yk=$(yoke_build \"$here\" \"$yk\") ;; esac\n\
kc() {{ if [ -n \"$id\" ]; then kitchen --kitchen-id \"$id\" \"$@\"; else kitchen \"$@\"; fi; }}\n",
        build = crate::kitchen_builds::SHELL,
    )
}

/// The script that writes the progress picture script, `pull-next.sh`, the two checks and `keep.sh` to `DIR`, each through a
/// temporary file, so a schedule running meanwhile reads the old file or the new one whole.
/// `pull-next.sh` goes first, since the idle check names it, and has no prelude: it runs in the
/// agent's own environment, with the `kitchen` on that agent's PATH. `keep.sh FOLDER LEAD
/// [SWARM ID]` then keeps both schedules, each running `sh` on its file: the run stays a short
/// line a re-run compares exactly, and a newer check reaches a schedule with the file. With
/// `YOKE_KITCHEN` set, its path goes to `DIR/kitchen`, which every script calls `kitchen` through.
pub fn install() -> String {
    let keep_sh = format!(
        "{}folder=${{1:?folder}}; lead=${{2:?lead}}\n\
idle=\"sh \\\"{DIR}/idle-check.sh\\\"${{id:+ $id}}\"; drain=\"sh \\\"{DIR}/backlog-drain.sh\\\"${{id:+ $id}}\"\n{} && \\\n{}\n",
        prelude(3),
        keep("kc", IDLE_CHECK, IDLE_EVERY, "\"$lead\"", "\"$folder\"", "\"$idle\""),
        keep("kc", DRAIN, DRAIN_EVERY, "\"$lead\"", "\"$folder\"", "\"$drain\""),
    );
    let mut out = format!("d=\"{DIR}\"; mkdir -p \"$d\" || exit 1\n[ -z \"${{YOKE_KITCHEN-}}\" ] || {{ printf '%s' \"$YOKE_KITCHEN\" > \"$d/kitchen.tmp\" && mv -f \"$d/kitchen.tmp\" \"$d/kitchen\"; }} || exit 1\n");
    // First, since the next-task script's tickets name it.
    out.push_str(&crate::progress_pictures::install());
    for (file, body) in [
        ("pull-next.sh", format!("{}\n", pull_next())),
        (
            "idle-check.sh",
            format!("{}{}\n", prelude(1), idle_check("kc")),
        ),
        (
            "backlog-drain.sh",
            format!("{}{}\n", prelude(1), drain_check("kc")),
        ),
        ("keep.sh", keep_sh),
        // Not a schedule: what a Concierge runs by hand (`ROOM_LINE`).
        ("room.sh", format!("{ROOM_OK}\n")),
        // Not a schedule: what an agent asks before a merge (`presence::merge_read`).
        ("../may-merge", crate::presence::merge_script()),
    ] {
        out.push_str(&format!(
            "cat > \"$d/{file}.tmp\" <<'YOKE_KEEP_BUSY' || exit 1\n{body}YOKE_KEEP_BUSY\nmv -f \"$d/{file}.tmp\" \"$d/{file}\" || exit 1\n"
        ));
    }
    out
}

/// The one command that keeps both schedules for the project in `folder`, sent to `lead`, in the
/// swarm `swarm` names, or the folder's own.
pub fn keep_line(folder: &str, lead: &str, swarm: Option<&str>) -> String {
    let id = swarm
        .map(|s| format!(" {}", sh_quote(s)))
        .unwrap_or_default();
    format!(
        "sh \"{DIR}/keep.sh\" {} {}{id}",
        sh_quote(folder),
        sh_quote(lead)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs `script` under /bin/sh with stubs: `bd` answers the work order with `ready` (and
    /// fails when `broken` is "bd"), `kitchen status` prints `status` and each other kitchen call
    /// is printed, and sysctl, top and df report a Mac with room unless `busy`.
    fn run(script: &str, ready: &str, status: &str, broken: &str, busy: bool) -> (i32, String) {
        let home = tempfile::tempdir().unwrap();
        run_in(home.path(), script, ready, status, broken, busy)
    }

    /// `run`, on a Mac with this home folder.
    fn run_in(
        home: &std::path::Path,
        script: &str,
        ready: &str,
        status: &str,
        broken: &str,
        busy: bool,
    ) -> (i32, String) {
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
df() {{ echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'; echo \"/dev/disk3s5 1 1 ${{DF_KIB:-104857600}} 84% /\"; }}; \
kitchen() {{ if [ \"$1\" = status ]; then printf '%s' '{status}'; else printf '<%s>' \"$@\"; echo; fi; }}"
        );
        let out = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(format!("{stubs}\n{script}"))
            .env("HOME", home)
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
        assert!(text.starts_with("Scheduled check from Yoke, not a person: the work order has 2 tasks this Mac has room for, and you are idle. Take your next task: run exactly the command below, give it 10 minutes, then work the task it claims. If it claims nothing, end your turn with a one-line report.\n"), "{text}");
        assert!(
            text.contains(&format!("\n{PULL_LINE}>")),
            "the ticket carries the claim command as written: {text}"
        );
    }

    #[test]
    fn neither_check_gives_work_to_an_agent_reserved_for_one_person() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join(".yoke/reserved");
        std::fs::create_dir_all(&dir).unwrap();
        let status = STATUS.replacen('{', r#"{"kitchen_id":"k1","#, 1);
        let run = |script: &str| run_in(home.path(), script, READY, &status, "", false);
        // `ash` is another swarm's; `wren` is held as well.
        for name in ["k1.birch", "k1.wren", "k2.ash"] {
            std::fs::write(dir.join(name), "m1").unwrap();
        }
        let (code, out) = run(&idle_check("kitchen"));
        assert_eq!(code, 0, "{out}");
        let who: Vec<_> = tickets(&out).into_iter().map(|(who, _)| who).collect();
        assert_eq!(who, ["ash"], "{out}");
        let (code, out) = run(&drain_check("kitchen"));
        assert_eq!(code, 0, "{out}");
        assert!(out.contains("Idle agents: 1 (the idle check gives each the claim command). Held agents: none. Reserved for one person, so give them no work: birch, wren. Route"), "{out}");

        // A file where the folder goes: nobody gets work, and the failure shows.
        std::fs::remove_dir_all(&dir).unwrap();
        std::fs::write(&dir, "").unwrap();
        for script in [idle_check("kitchen"), drain_check("kitchen")] {
            let (code, out) = run(&script);
            assert_eq!(code, 2, "{out}");
            assert!(tickets(&out).is_empty(), "{out}");
        }
    }

    /// What an agent ran when the preamble spelled the whole command out is what the file holds.
    #[test]
    fn the_next_task_script_is_the_command_the_preamble_spells_out() {
        let spelled = crate::preamble::render_with(
            "01J",
            &crate::preamble::Scope::default(),
            &crate::chat::Author::default(),
            "",
            "hi",
            0,
        );
        let command = spelled
            .split_once("not queued.\n  `")
            .and_then(|(_, rest)| rest.split_once("`\n  Pass the ticket's text"))
            .expect("the command in its code span")
            .0;
        assert!(command.starts_with("( me=") && command.ends_with(" )"));
        let home = home();
        let file = home.path().join(".yoke/keep-busy/pull-next.sh");
        assert_eq!(
            std::fs::read_to_string(file).unwrap(),
            format!("{command}\n")
        );
    }

    /// The short line claims the first task, queues it to the agent that ran it through the
    /// `kitchen` on that agent's PATH, not the one `install` was given, and still checks the room.
    #[test]
    fn the_next_task_line_claims_for_the_agent_that_runs_it() {
        use std::os::unix::fs::PermissionsExt;
        let home = home();
        let stand_in = |name: &str, body: &str| {
            let f = home.path().join(name);
            std::fs::write(&f, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o755)).unwrap();
            f
        };
        stand_in("bin/kitchen", "printf '%s\\0' \"$@\"; echo");
        let other = stand_in("other-kitchen", "echo wrong kitchen");
        std::fs::write(
            home.path().join(".yoke/keep-busy/kitchen"),
            other.display().to_string(),
        )
        .unwrap();
        let line = format!("YOKE_ROOM_WAIT_S=0 KITCHEN_AGENT=nova {PULL_LINE}");
        let (ok, out) = sh(&home, &line, "", false);
        assert!(ok, "{out:?}");
        assert_eq!(
            out,
            [
                vec!["ticket", "nova", "x-1: First (claimed from the work order)"],
                vec![crate::progress_pictures::STEP],
                vec!["Claimed x-1"]
            ]
        );
        stand_in(
            "bin/top",
            "for _ in 1 2 3; do echo 'CPU usage: 5.0% user, 5.0% sys, 5.0% idle'; done",
        );
        let (ok, out) = sh(&home, &line, "", false);
        let said = out.concat().join("\n");
        assert!(ok && said.contains("no room in 3 checks"), "{said}");
        assert!(!said.contains("Claimed"), "{said}");
    }

    /// On a Mac short of the disk a build wants, the short line passes over the first task and
    /// claims the light one, as the whole command does.
    #[test]
    fn the_next_task_line_takes_only_a_light_task_on_a_mac_short_of_disk() {
        let home = home();
        let stand_in = |name: &str, body: &str| {
            std::fs::write(
                home.path().join("bin").join(name),
                format!("#!/bin/sh\n{body}\n"),
            )
            .unwrap();
        };
        stand_in("kitchen", "printf '%s\\0' \"$@\"; echo");
        stand_in(
            "bd",
            r#"case "$1" in list) echo '[]';; ready) echo '[{"id":"x-1","priority":1,"title":"Rust"},{"id":"x-2","priority":2,"title":"Docs","labels":["disk:light"]}]';; esac"#,
        );
        stand_in("df", "echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'; echo '/dev/disk3s5 1 1 15728640 84% /'");
        let line = format!(
            "unset YOKE_CARGO_MIN_FREE_GIB; YOKE_ROOM_WAIT_S=0 KITCHEN_AGENT=nova {PULL_LINE}"
        );
        let (ok, out) = sh(&home, &line, "", false);
        assert!(ok, "{out:?}");
        assert_eq!(
            out,
            [
                vec!["ticket", "nova", "x-2: Docs (claimed from the work order)"],
                vec![crate::progress_pictures::STEP],
                vec!["Claimed x-2"]
            ]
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
    fn a_mac_short_of_disk_counts_only_the_tasks_a_claim_there_takes() {
        let light = r#"[{"id":"x-1","priority":1,"title":"Rust"},{"id":"x-2","priority":2,"title":"Docs","labels":["disk:light"]}]"#;
        let short = |script: String| format!("DF_KIB=15728640; {script}");
        for script in [idle_check("kitchen"), drain_check("kitchen")] {
            let (code, out) = run(&short(script.clone()), light, STATUS, "", false);
            assert_eq!(code, 0, "{out}");
            assert!(
                out.contains("the work order has 1 tasks this Mac has room for"),
                "{out}"
            );
            // Every task may build: a ticket would only send an agent to be refused.
            assert_eq!(
                run(&short(script), READY, STATUS, "", false),
                (0, String::new())
            );
        }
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
                "Scheduled backlog check from Yoke, not a person: the work order has 2 tasks this Mac has room for. Idle agents: 2 (the idle check gives each the claim command). Held agents: wren. Route what the claim leaves to you: unblock or re-ticket held agents, and do or assign tasks labelled needs-access, and give each support ticket (labelled ticket) to an agent that can answer it. Start no new agents for this: automatic staffing adds them when the person turned it on. People's messages come first: before this, answer any .md files in the waiting folder that Yoke's messages to you name (it is under ~/.yoke/waiting/ on your machine), as they say.>\n".to_string()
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

    /// A throwaway home with `install` run in it, and a `bin` of stand-ins: `kitchen` accepts only
    /// `--kitchen-id k1`, answers `schedule ls` with `$EXISTING` and `status` with `STATUS`, prints
    /// every other call's arguments NUL-separated on a line, and fails `schedule rm` when
    /// `$RM_FAILS` is set; `bd`, `sysctl`, `top` and `df` report READY and a Mac with room.
    fn home() -> tempfile::TempDir {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        let status = STATUS.replace('\n', " ");
        for (name, body) in [
            ("kitchen", format!("[ \"$1\" = --kitchen-id ] && [ \"$2\" = k1 ] || {{ echo \"wrong swarm: $*\" >&2; exit 9; }}; shift 2\n\
case \"$1 $2\" in 'schedule ls') printf '%s' \"$EXISTING\";; status*) printf '%s' '{status}';; *) printf '%s\\0' \"$@\"; echo; [ \"$2\" != rm ] || [ -z \"$RM_FAILS\" ];; esac")),
            ("bd", format!("case \"$1\" in list) echo '[]';; ready) printf '%s' '{READY}';; esac")),
            ("sysctl", "echo 80".into()),
            ("top", "for _ in 1 2 3; do echo 'CPU usage: 5.0% user, 5.0% sys, 90.0% idle'; done".into()),
            ("df", "echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'; echo '/dev/disk3s5 1 1 104857600 84% /'".into()),
        ] {
            let f = bin.join(name);
            std::fs::write(&f, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let out = sh(&home, &install(), "", false);
        assert!(out.0, "{:?}", out.1);
        home
    }

    /// Runs `script` in `home` with its stand-ins first on PATH: whether it succeeded, and each
    /// line it printed split at NULs.
    fn sh(
        home: &tempfile::TempDir,
        script: &str,
        existing: &str,
        rm_fails: bool,
    ) -> (bool, Vec<Vec<String>>) {
        let path = format!(
            "{}:/usr/bin:/bin:/usr/sbin:/sbin",
            home.path().join("bin").display()
        );
        let out = std::process::Command::new("/bin/sh")
            .args(["-c", script])
            .env("HOME", home.path())
            .env("PATH", path)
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
    }

    #[test]
    fn an_agent_can_check_an_owners_merge_with_the_script_installed_here() {
        use crate::presence::{merge_key, merge_read};
        let home = home();
        let said = |member: &str| sh(&home, &merge_read(&merge_key("P", member)), "", false).1;
        assert_eq!(said("kim"), [["no"]]);
        let at = crate::chat::now_ms() / 1000;
        let key = merge_key("P", "kim");
        let file = format!(r#"{{"owner_merges":["{key}"],"owner_merges_at":{at}}}"#);
        std::fs::write(home.path().join(".yoke/presence.json"), file).unwrap();
        assert_eq!(said("kim"), [["yes"]]);
        assert_eq!(said("lee"), [["no"]]);
        std::fs::remove_file(home.path().join(".yoke/may-merge")).unwrap();
        assert!(said("kim").is_empty(), "no script, no yes");
    }

    #[test]
    fn a_kitchen_install_was_given_is_the_one_every_script_calls() {
        use std::os::unix::fs::PermissionsExt;
        let home = home();
        let dir = home.path().join("app's kitchen");
        std::fs::create_dir(&dir).unwrap();
        let app = dir.join("kitchen");
        let log = home.path().join("app.log");
        std::fs::write(
            &app,
            format!(
                "#!/bin/sh\necho \"$*\" >> {}\ncase \"$3 $4\" in 'schedule ls') echo '[]';; status*) printf '%s' '{}';; esac\n",
                sh_quote(&log.display().to_string()),
                STATUS.replace('\n', " ")
            ),
        )
        .unwrap();
        std::fs::set_permissions(&app, std::fs::Permissions::from_mode(0o755)).unwrap();
        let given = format!(
            "YOKE_KITCHEN={}\n{}",
            sh_quote(&app.display().to_string()),
            install()
        );
        assert!(sh(&home, &given, "", false).0);
        // Kept without the variable, as the Concierge's preamble keeps them: still that kitchen,
        // and the schedules run their files as before.
        let (ok, out) = sh(&home, &keep_line("/work/p", "sous", Some("k1")), "", false);
        assert!(
            ok && out.is_empty(),
            "the kitchen on PATH answered: {out:?}"
        );
        let idle = format!(
            "sh \"{}/.yoke/keep-busy/idle-check.sh\" k1",
            home.path().display()
        );
        let calls = std::fs::read_to_string(&log).unwrap();
        assert!(
            calls.lines().any(|l| l == format!("--kitchen-id k1 schedule add idle-check --every 5m --to sous --cwd /work/p --run {idle}")),
            "{calls}"
        );
        let (_, out) = sh(&home, &idle, "", false);
        assert!(out.is_empty(), "the kitchen on PATH answered: {out:?}");
        assert!(std::fs::read_to_string(&log)
            .unwrap()
            .lines()
            .any(|l| l == "--kitchen-id k1 status"));
    }

    #[test]
    fn the_room_check_a_concierge_runs_is_there_once_installed() {
        let empty = tempfile::tempdir().unwrap();
        std::fs::create_dir(empty.path().join("bin")).unwrap();
        assert!(!sh(&empty, ROOM_LINE, "", false).0, "not written yet");
        let home = home();
        assert!(sh(&home, ROOM_LINE, "", false).0);
        let full = "echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'; echo '/dev/disk3s5 1 1 15728640 84% /'";
        std::fs::write(home.path().join("bin/df"), format!("#!/bin/sh\n{full}\n")).unwrap();
        let (ok, said) = sh(&home, ROOM_LINE, "", false);
        assert!(!ok);
        assert_eq!(said, [["No room: disk 15 GiB free, needs 20 GiB."]]);
    }

    #[test]
    fn a_kept_kitchen_that_is_gone_falls_back_to_the_one_on_path() {
        let home = home();
        let idle = format!(
            "sh \"{}/.yoke/keep-busy/idle-check.sh\" k1",
            home.path().display()
        );
        let before = sh(&home, &idle, "", false);
        let kept = home.path().join(".yoke/keep-busy/kitchen");
        // A file that can't run: the stand-in's script, without its execute bit.
        let plain = home.path().join("kitchen-noexec");
        std::fs::write(&plain, "#!/bin/sh\nexit 9\n").unwrap();
        for gone in [
            "/nowhere/kitchen".to_string(),
            home.path().join("bin").display().to_string(),
            plain.display().to_string(),
        ] {
            std::fs::write(&kept, &gone).unwrap();
            assert_eq!(sh(&home, &idle, "", false), before, "kept {gone}");
        }
    }

    #[test]
    fn keeping_both_adds_each_once_and_a_re_run_leaves_them_alone() {
        let home = home();
        let folder = "/work/it's here";
        let line = keep_line(folder, "sous", Some("k1"));
        assert!(line.len() < 200, "{line}");
        let calls = |existing: &str| {
            let (ok, lines) = sh(&home, &line, existing, false);
            assert!(ok, "{lines:?}");
            lines
        };
        let added = calls("[]");
        let dir = home.path().join(".yoke/keep-busy").display().to_string();
        let row = |name: &str, every: &str, file: &str| {
            vec![
                "schedule".to_string(),
                "add".into(),
                name.into(),
                "--every".into(),
                every.into(),
                "--to".into(),
                "sous".into(),
                "--cwd".into(),
                folder.into(),
                "--run".into(),
                format!("sh \"{dir}/{file}\" k1"),
            ]
        };
        assert_eq!(
            added,
            [
                row("idle-check", "5m", "idle-check.sh"),
                row("backlog-drain", "30m", "backlog-drain.sh")
            ]
        );
        // What `schedule ls` then lists for them, from what was added.
        let listed = |paused: [Option<&str>; 2], cwd: &str| {
            serde_json::Value::from(
                added
                    .iter()
                    .zip(paused)
                    .map(|(a, p)| serde_json::json!({"name": a[2], "when": format!("every {}", a[4]), "to": a[6], "paused": p, "command": {"cwd": cwd, "run": a[10]}}))
                    .collect::<Vec<_>>(),
            )
            .to_string()
        };
        assert!(
            calls(&listed([None, None], folder)).is_empty(),
            "a re-run changes nothing"
        );
        assert_eq!(
            calls(&listed([Some("3 failures"), None], folder)),
            [["schedule", "resume", "idle-check"]],
            "a paused one is resumed"
        );
        // A schedule of that name that differs (here: sent to another agent) gives way. The
        // folder isn't compared: the swarm may store it in another spelling (a symlink resolved).
        let other = listed([None, None], folder).replace("\"sous\"", "\"wren\"");
        let moved = calls(&other);
        assert_eq!(moved.len(), 4, "{moved:?}");
        assert_eq!(moved[0], ["schedule", "rm", "idle-check"]);
        assert_eq!(moved[1], row("idle-check", "5m", "idle-check.sh"));
        assert!(calls(&listed([None, None], "/private/work/it's here")).is_empty());
        // A removal that fails adds nothing beside the old one.
        let (ok, failed) = sh(&home, &line, &other, true);
        assert!(!ok);
        assert_eq!(failed, [["schedule", "rm", "idle-check"]]);
    }

    #[test]
    fn the_scheduled_run_tickets_an_idle_agent_on_its_first_run() {
        let home = home();
        let (ok, out) = sh(
            &home,
            "sh \"$HOME/.yoke/keep-busy/idle-check.sh\" k1",
            "",
            false,
        );
        assert!(ok, "{out:?}");
        let who: Vec<&str> = out
            .iter()
            .filter(|l| l[0] == "ticket")
            .map(|l| l[1].as_str())
            .collect();
        assert_eq!(who, ["birch", "ash"], "{out:?}");
        let (ok, out) = sh(
            &home,
            "sh \"$HOME/.yoke/keep-busy/backlog-drain.sh\" k1",
            "",
            false,
        );
        assert!(ok, "{out:?}");
        let who: Vec<&str> = out
            .iter()
            .filter(|l| l[0] == "ticket")
            .map(|l| l[1].as_str())
            .collect();
        assert_eq!(who, ["sous"], "{out:?}");
    }
}
