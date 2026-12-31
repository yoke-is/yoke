//! The node's own calls, and those of a Yoke on another Mac over a stand-in ssh, on a Mac with
//! Yoke's own Kitchen (build 39) and one the person chose in Settings (build 40).

use super::*;
use crate::bridge::tests::Rig;
use crate::kitchen_builds::{served, Saved, Served};
use crate::yoked::done::State;
use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};

/// Stand-in build `$v`. `up` in the home folder holds the build that runs swarm i1; every other
/// build is refused, as the real one refuses a client of another format.
const BUILD: &str = r#"#!/bin/sh
v=@V@ home='@HOME@'
up=$(cat "$home/up" 2>/dev/null)
case "$1" in
  ls) r=true; [ -n "$up" ] || r=false
    echo "{\"kitchens\":[{\"id\":\"i1\",\"name\":\"chef\",\"cwd\":\"/w\",\"running\":$r}]}"; exit ;;
esac
[ "$up" = "$v" ] || { echo "ERR_KITCHEN UNSUPPORTED: another build runs this kitchen" >&2; exit 1; }
case "$1" in
  suspend) rm "$home/up" ;;
  *) echo '{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle"}]}' ;;
esac
"#;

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
        let body = BUILD.replace("@V@", v);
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
        fs::write(self.home.join("up"), v).unwrap();
        let link = self.home.join(".kitchen/kitchens/i1/bin/kitchen");
        fs::create_dir_all(link.parent().unwrap()).unwrap();
        let yokes = self.home.join(yokes);
        if linked {
            symlink(if v == "40" { &self.chosen } else { &yokes }, link).unwrap();
        }
    }

    fn up(&self) -> bool {
        self.home.join("up").exists()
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
        assert_eq!(said, (State::Done, "Stopped 1 swarms.".into()), "{yokes}");
        assert!(read.is_ok() && !mac.up(), "{yokes} {v} {linked}");
    }
    // One that isn't a Kitchen at all.
    let mac = Mac::new(YOKES);
    mac.runs("39", YOKES, true);
    mac.choose(Path::new("/bin/echo"));
    assert_eq!(mac.stop(YOKES).0, State::Done);
    assert!(!mac.up());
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
    }
}

#[test]
fn a_yoke_on_another_mac_reaches_the_swarm_whichever_build_runs_it() {
    for yokes in [YOKES, FOUND] {
        for (v, linked) in [("40", true), ("40", false), ("39", true)] {
            let mac = Mac::new(yokes);
            mac.runs(v, yokes, linked);
            let b = &mac.rig.bridge;
            let what = format!("{yokes} {v} {linked}");
            b.kitchen_call("box", "i1", &["status"]).expect(&what);
            b.suspend_kitchen("box", "i1").expect(&what);
            assert!(!mac.up(), "{what}");
        }
    }
}

#[test]
fn a_yoke_on_another_mac_goes_on_without_a_choice_that_cant_be_used() {
    for yokes in [YOKES, FOUND] {
        let mac = Mac::new(yokes);
        mac.runs("39", yokes, false);
        fs::remove_file(&mac.chosen).unwrap();
        let args = ["kitchen", "suspend", "--kitchen-id", "i1"].map(String::from);
        let out = mac.rig.bridge.run("box", None, &args, CALL_TIMEOUT);
        let out = out.unwrap();
        assert!(out.success() && !mac.up(), "{yokes}: {}", out.stderr);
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
