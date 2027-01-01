//! The node's own calls, and those of a Yoke on another Mac over a stand-in ssh, on a Mac with
//! Yoke's own Kitchen (build 39) and one the person chose in Settings (build 40).

use super::*;
use crate::bridge::tests::Rig;
use crate::kitchen_builds::{served, Saved, Served};
use crate::yoked::done::State;
use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::time::Instant;

/// Stand-in build `$v`. `up-ID` in the home folder holds the build that runs swarm ID; every other
/// build is refused, as the real one refuses a client of another format. A swarm still shows as
/// running for a moment after its suspend, as a real one does until its supervisor exits and lets go
/// of its lock.
const BUILD: &str = r#"#!/bin/sh
v=@V@ home='@HOME@'
echo "$v $1" >> "$home/calls"
case "$1" in
  ls) all=
    for f in "$home"/up-*; do
      r=false; [ ! -s "$f" ] || r=true
      all="$all,{\"id\":\"${f##*-}\",\"name\":\"chef\",\"cwd\":\"/w\",\"running\":$r}"
    done
    echo "{\"kitchens\":[${all#,}]}"; exit ;;
esac
up="$home/up-$3"
[ "$(cat "$up")" = "$v" ] || { echo "ERR_KITCHEN UNSUPPORTED: another build runs this kitchen" >&2; exit 1; }
case "$1" in
  suspend) (sleep 0.5; : > "$up"; : > "$home/.kitchen/kitchens/$3/supervisor.lock") >/dev/null 2>&1 & ;;
  *) echo '{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle"}]}' ;;
esac
"#;
/// Chosen by mistake: each exits 0 and stops nothing.
const NOT_A_KITCHEN: &str = "#!/bin/sh\necho hello\n";
const EMPTY_LIST: &str = "#!/bin/sh\necho '{\"kitchens\":[]}'\n";
const HANGS: &str = "#!/bin/sh\nexec sleep 300\n";

struct Mac {
    rig: Rig,
    home: PathBuf,
    chosen: PathBuf,
}

impl Mac {
    /// Yoke's own build, `yokes` in the home folder, is what a lookup finds.
    fn new(yokes: &str) -> Mac {
        let rig = Rig::new();
        let home = fs::canonicalize(rig.dir.path()).unwrap();
        let (chosen, found) = (home.join("chosen/kitchen"), home.join(yokes));
        rig.bridge.know_kitchen_on("box", found.to_str().unwrap());
        let mac = Mac { rig, home, chosen };
        mac.build("39", &found);
        mac.build("40", &mac.chosen);
        mac.choose(&mac.chosen);
        mac
    }

    fn build(&self, v: &str, at: &Path) {
        fs::create_dir_all(at.parent().unwrap()).unwrap();
        self.program(at, &BUILD.replace("@V@", v));
    }

    fn program(&self, at: &Path, body: &str) {
        fs::write(at, body.replace("@HOME@", self.home.to_str().unwrap())).unwrap();
        fs::set_permissions(at, fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn settings(&self) -> Store {
        Store::new(crate::store::installed_dir(&self.home))
    }

    /// As Settings on that Mac saves it.
    fn choose(&self, path: &Path) {
        let mut config = self.settings().load_config().unwrap();
        config.tools.kitchen = Some(path.to_str().unwrap().into());
        self.settings().save_config(&config).unwrap();
    }

    /// Build `v` runs the swarm: 40, the chosen one, or 39, at `yokes`. `linked` as Kitchen links
    /// it in the swarm's folder.
    fn runs(&self, v: &str, yokes: &str, linked: bool) {
        fs::write(self.home.join("up-i1"), v).unwrap();
        let link = self.swarm("i1").join("bin/kitchen");
        let yokes = self.home.join(yokes);
        if linked {
            symlink(if v == "40" { &self.chosen } else { &yokes }, link).unwrap();
        }
    }

    /// Swarm `id`'s folder, as Kitchen makes it.
    fn swarm(&self, id: &str) -> PathBuf {
        let dir = self.home.join(".kitchen/kitchens").join(id);
        fs::create_dir_all(dir.join("bin")).unwrap();
        fs::write(dir.join("project.json"), "{}").unwrap();
        dir
    }

    fn up(&self) -> bool {
        fs::metadata(self.home.join("up-i1")).unwrap().len() > 0
    }

    /// How often `what` was asked of any build.
    fn asked(&self, what: &str) -> usize {
        let calls = fs::read_to_string(self.home.join("calls")).unwrap_or_default();
        calls.lines().filter(|l| l.ends_with(what)).count()
    }

    /// The node, whose PATH finds Yoke's own build at `yokes`.
    fn node(&self, yokes: &str) -> Local {
        let dir = self.home.join(yokes);
        Local {
            path: format!("{}:/usr/bin:/bin", dir.parent().unwrap().display()),
            home: self.home.clone(),
            settings: self.settings(),
        }
    }

    fn stop(&self, yokes: &str) -> (State, String) {
        crate::yoked::server::run("stop", &self.node(yokes))
    }
}

const YOKES: &str = ".yoke/kitchen/0.1.0-39/kitchen";
/// One found on the PATH, which isn't a build of Yoke's own.
const FOUND: &str = "found/kitchen";

#[test]
fn the_nodes_stop_reaches_the_swarm_whichever_build_runs_it() {
    for (yokes, v, linked) in [
        (YOKES, "40", true),
        (YOKES, "40", false),
        (FOUND, "40", true),
        (YOKES, "39", true),
        (YOKES, "39", false),
    ] {
        let mac = Mac::new(yokes);
        mac.runs(v, yokes, linked);
        let read = mac.node(yokes).status("i1");
        let said = mac.stop(yokes);
        assert_eq!(said.0, State::Done, "{}", said.1);
        // The chosen build was asked, and refused, only where nothing says which one runs it.
        let refused = v == "39" && !linked;
        assert_eq!(said.1.contains("another build runs"), refused, "{}", said.1);
        assert!(said.1.starts_with("Stopped 1 swarms."), "{}", said.1);
        assert!(read.is_ok() && !mac.up(), "{yokes} {v} {linked}");
    }
}

#[test]
fn a_chosen_program_that_says_yes_and_does_nothing_never_counts_as_a_stop() {
    let lies = BUILD
        .replace("up-$3", "up-none")
        .replace("exit 1;", "exit 0;");
    for (body, linked) in [
        (NOT_A_KITCHEN, false),
        (EMPTY_LIST, true),
        (EMPTY_LIST, false),
        (&lies, false),
    ] {
        let mac = Mac::new(YOKES);
        mac.runs("39", YOKES, linked);
        mac.program(&mac.chosen, body);
        let (state, said) = mac.stop(YOKES);
        assert!(state == State::Done && !mac.up(), "{body} {linked}: {said}");
        assert!(said.starts_with("Stopped 1 swarms."), "{said}");
        // Asked, it is named once; with a link it never was, and its empty list says nothing.
        let named = said.matches("chosen in Settings").count();
        assert_eq!(named, usize::from(!linked), "{said}");
    }
    // Nothing can stop it: said as a failure, by its name.
    let mac = Mac::new(YOKES);
    mac.runs("38", YOKES, false);
    let (state, said) = mac.stop(YOKES);
    assert!(
        state == State::Failed && said.starts_with("chef: "),
        "{said}"
    );
    assert!(!said.contains("used another one") && mac.up(), "{said}");
}

/// `BUILD` 39 with `first` run before its `ls`.
fn listing(first: &str) -> String {
    let build = BUILD.replace("@V@", "39");
    build.replace("  ls) all=", &format!("  ls) {first}\n    all="))
}

#[test]
fn a_stop_is_complete_only_once_every_kitchen_that_may_run_a_swarm_answered() {
    let stopped = EMPTY_LIST.replace(
        "[]",
        r#"[{"id":"i1","name":"chef","cwd":"/w","running":false}]"#,
    );
    // Shows it running until asked to suspend it, which it doesn't do.
    let flips = listing("[ ! -e \"$home/asked\" ] || { echo '{\"kitchens\":[]}'; exit; }")
        .replace("up=\"", ": > \"$home/asked\"; exit\nup=\"");
    let (hangs, fails) = (listing("exec sleep 300"), listing("exit 1"));
    let slow = listing("sleep 12");
    let then_hangs = listing("! grep -q suspend \"$home/calls\" || exec sleep 300");
    // What the chosen program and the swarm's own do, whether that one is linked, which build
    // stops the swarm, whether its supervisor holds its lock, and whether Stop is complete.
    let rows = [
        (EMPTY_LIST, &hangs, true, "39", None, false),
        (EMPTY_LIST, &hangs, false, "39", None, false),
        (EMPTY_LIST, &fails, true, "39", None, false),
        (EMPTY_LIST, &fails, false, "39", None, false),
        (EMPTY_LIST, &slow, true, "39", None, true),
        (&stopped, &hangs, true, "39", None, false),
        (&stopped, &fails, false, "39", None, false),
        (&flips, &then_hangs, true, "38", None, false),
        (&flips, &hangs, true, "39", None, false),
        (&flips, &hangs, false, "39", None, false),
        (NOT_A_KITCHEN, &fails, true, "39", None, false),
        // Kitchen's own lock settles it, whatever the lists say.
        (EMPTY_LIST, &fails, true, "", Some(false), true),
        (EMPTY_LIST, &stopped, true, "39", Some(true), false),
    ];
    // one-shot: one row of this test each
    std::thread::scope(|scope| {
        for (n, (chosen, own, linked, v, held, complete)) in rows.into_iter().enumerate() {
            scope.spawn(move || {
                let mac = Mac::new(YOKES);
                mac.runs(v, YOKES, linked);
                mac.program(&mac.chosen, chosen);
                mac.program(&mac.home.join(YOKES), own);
                let lock = mac.home.join(".kitchen/kitchens/i1/supervisor.lock");
                let lock = held.map(|held| (fs::File::create(lock).unwrap(), held));
                if let Some((lock, true)) = &lock {
                    lock.lock().unwrap();
                }
                let started = Instant::now();
                let (state, said) = mac.stop(YOKES);
                let took = started.elapsed().as_secs();
                assert!(took < 50, "{n}: {took} s: {said}");
                assert_eq!(state == State::Done, complete, "{n}: {said}");
                assert_eq!(mac.up(), !complete, "{n}: {said}");
                let named = said.contains(YOKES) || held.is_some();
                assert!(complete || named, "{n}: {said}");
            });
        }
    });
}

#[test]
fn a_kitchen_that_cant_answer_spoils_a_stop_only_where_it_may_run_a_swarm() {
    let mac = Mac::new(YOKES);
    mac.program(&mac.chosen, "#!/bin/sh\nexit 1\n");
    let (state, said) = mac.stop(YOKES);
    assert_eq!(state, State::Done, "no swarm was ever here: {said}");
    // Another one, that only swarm i2 links to: Stop still ends the swarm it can see.
    mac.runs("39", YOKES, true);
    let other = mac.home.join("other/kitchen");
    mac.build("41", &other);
    mac.program(&other, "#!/bin/sh\nexit 1\n");
    symlink(&other, mac.swarm("i2").join("bin/kitchen")).unwrap();
    let (state, said) = mac.stop(YOKES);
    assert!(state == State::Failed && !mac.up(), "{said}");
    assert!(said.contains(other.to_str().unwrap()), "{said}");
    fs::remove_file(&other).unwrap();
    mac.build("40", &mac.chosen);
    let (state, said) = mac.stop(YOKES);
    assert_eq!(state, State::Done, "no longer installed: {said}");
}

#[test]
fn what_isnt_a_swarm_in_kitchens_folder_never_spoils_a_stop() {
    let mac = Mac::new(YOKES);
    mac.runs("39", YOKES, true);
    mac.program(&mac.chosen, "#!/bin/sh\nexit 1\n");
    let all = mac.home.join(".kitchen/kitchens");
    fs::write(all.join(".DS_Store"), "x").unwrap();
    fs::create_dir_all(all.join("old/bin")).unwrap();
    for stopped in [1, 0] {
        let (state, said) = mac.stop(YOKES);
        assert!(state == State::Done && !mac.up(), "{said}");
        assert!(
            said.starts_with(&format!("Stopped {stopped} swarms.")),
            "{said}"
        );
    }
    // With its own file the same folder is a swarm, which the broken program may run.
    fs::write(all.join("old/project.json"), "{}").unwrap();
    let (state, said) = mac.stop(YOKES);
    assert_eq!(state, State::Failed, "{said}");
}

#[test]
fn a_chosen_program_that_hangs_costs_a_stop_of_several_swarms_its_wait_once() {
    // It hangs at once, or only when asked to suspend.
    let late = BUILD
        .replace("  suspend)", "  none)")
        .replace("up=\"", "[ $1 = ls ] || exec sleep 300\nup=\"");
    // one-shot: one row of this test each
    std::thread::scope(|scope| {
        for (body, within) in [(HANGS, 25), (&late, 32)] {
            scope.spawn(move || {
                let mac = Mac::new(YOKES);
                mac.runs("39", YOKES, false);
                for id in ["i2", "i3"] {
                    fs::write(mac.home.join(format!("up-{id}")), "39").unwrap();
                    mac.swarm(id);
                }
                mac.program(&mac.chosen, body);
                let started = Instant::now();
                let (state, said) = mac.stop(YOKES);
                let took = started.elapsed().as_secs();
                assert!(took < within, "{took} s: {said}");
                assert_eq!(state, State::Done, "{said}");
                assert!(said.starts_with("Stopped 3 swarms. "), "{said}");
                assert_eq!(said.matches("chosen in Settings").count(), 1, "{said}");
            });
        }
    });
}

#[test]
fn a_choice_that_cant_be_used_leaves_the_nodes_stop_working_and_is_said() {
    for what in ["gone", "not runnable", "not a full path", "no Settings"] {
        let mac = Mac::new(YOKES);
        mac.runs("39", YOKES, false);
        match what {
            "gone" => fs::remove_file(&mac.chosen).unwrap(),
            "not runnable" => {
                fs::set_permissions(&mac.chosen, fs::Permissions::from_mode(0o644)).unwrap()
            }
            "not a full path" => mac.choose(Path::new("chosen/kitchen")),
            _ => fs::write(mac.settings().dir().join("config.json"), "{").unwrap(),
        }
        let (state, said) = mac.stop(YOKES);
        assert_eq!(state, State::Done, "{what}: {said}");
        assert!(!mac.up(), "{what}");
        assert!(said.starts_with("Stopped 1 swarms. "), "{what}: {said}");
        assert!(
            said.ends_with("so Stop used another one."),
            "{what}: {said}"
        );
        // Nothing runs now, so no other one was used.
        let (_, said) = mac.stop(YOKES);
        assert!(said.starts_with("Stopped 0 swarms. "), "{what}: {said}");
        assert!(!said.contains("another one"), "{what}: {said}");
    }
}

#[test]
fn a_yoke_on_another_mac_reaches_the_swarm_whichever_build_runs_it() {
    for yokes in [YOKES, FOUND] {
        for (v, linked) in [("40", true), ("40", false), ("39", true), ("39", false)] {
            let mac = Mac::new(yokes);
            mac.runs(v, yokes, linked);
            let b = &mac.rig.bridge;
            let what = format!("{yokes} {v} {linked}");
            // Only a suspend is asked of a second build: the chosen one refuses the others.
            let refused = v == "39" && !linked;
            for once in ["status", "ticket", "resume-only"] {
                let said = b.kitchen_call("box", "i1", &[once]);
                assert_eq!(said.is_err(), refused, "{what} {once}");
                assert_eq!(mac.asked(once), 1, "{what} {once}");
            }
            b.suspend_kitchen("box", "i1").expect(&what);
            assert!(!mac.up(), "{what}");
        }
    }
}

#[test]
fn a_program_on_another_mac_that_says_yes_and_does_nothing_never_counts_as_a_stop() {
    for body in [NOT_A_KITCHEN, EMPTY_LIST] {
        let mac = Mac::new(YOKES);
        mac.runs("39", YOKES, false);
        mac.program(&mac.chosen, body);
        mac.rig.bridge.suspend_kitchen("box", "i1").unwrap();
        assert!(!mac.up(), "{body}");
        // Nor when no program there can stop it.
        mac.runs("38", YOKES, false);
        let said = mac.rig.bridge.suspend_kitchen("box", "i1").unwrap_err();
        assert!(said.to_string().contains("another build runs"), "{said}");
        assert!(mac.up(), "{body}");
    }
}

#[test]
fn a_yoke_on_another_mac_goes_on_without_a_choice_that_cant_be_used() {
    for yokes in [YOKES, FOUND] {
        let mac = Mac::new(yokes);
        mac.runs("39", yokes, false);
        fs::remove_file(&mac.chosen).unwrap();
        let args = ["kitchen", "status", "--kitchen", "i1"].map(String::from);
        let out = mac.rig.bridge.run("box", None, &args, CALL_TIMEOUT);
        let out = out.unwrap();
        assert!(out.success(), "{yokes}: {}", out.stderr);
        let chosen = mac.chosen.to_str().unwrap();
        assert!(out.stderr.contains(chosen), "{yokes}: {}", out.stderr);
    }
}

#[test]
fn a_start_from_another_mac_is_by_the_build_that_ran_the_swarm() {
    let mac = Mac::new(FOUND);
    mac.runs("40", FOUND, true);
    let by = served(&mac.rig.bridge, "box", "i1", &Saved::default()).unwrap();
    let chosen = mac.chosen.to_str().unwrap().into();
    let newer = None;
    assert_eq!(by, Some(Served { by: chosen, newer }));
}
