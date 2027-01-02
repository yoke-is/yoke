//! Starts where Yoke keeps more than one build of Kitchen, on this Mac and on a worker.

use super::*;
use crate::bridge::tests::Rig;
use crate::store::LOCAL;
use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};

/// A stand-in build `$v` that reads saved format `$reads`, for one kitchen, `chef` (id i1). As the
/// real one does, a start checks everything, links `bin/kitchen` to itself and only then saves; a
/// supervisor answers no newer client, and a client no newer supervisor. In the home folder, `up`
/// holds the build whose supervisor runs, `builds.log` every call, and `refuse-V` the code that
/// build V refuses a start with, after it has changed the link when `late-V` exists too, and saved
/// all the same when `saves-V` does. `cwd` holds another folder for it, where a stopped one (id i0)
/// is listed first.
const BUILD: &str = r#"#!/bin/sh
v=@V@ reads=@READS@ ops='@OPS@' home=@HOME@
k="$home/.kitchen/kitchens/i1"; up=$(cat "$home/up" 2>/dev/null)
echo "$v $*" >> "$home/builds.log"
format=$(sed -n 's/.*"version":\([0-9]*\).*/\1/p' "$k/state.json")
last=$(sed -n 's/.*"build":"\([^"]*\)".*/\1/p' "$k/state.json")
said=null; [ -z "$last" ] || said="{\"id\":\"s-$last\",\"build\":\"0.1.0 ($last)\"}"
own() { [ "$up" = "$v" ] || { echo "ERR_KITCHEN UNSUPPORTED: this kitchen's supervisor (pid 7) runs an older build" >&2; exit 1; }; }
case "$1" in
  --version) echo "kitchen 0.1.0 ($v)" ;;
  ls) running=false; [ -z "$up" ] || running=true
    [ -e "$home/no-format" ] && format=null
    cwd=$(cat "$home/cwd" 2>/dev/null) || cwd=/work/chef
    also=; [ -e "$home/cwd" ] && also="{\"id\":\"i0\",\"name\":\"old\",\"cwd\":\"$cwd\",\"running\":false},"
    echo "{\"formats\":{\"request\":8,\"state\":$reads},\"operations\":[$ops],\"kitchens\":[$also{\"id\":\"i1\",\"name\":\"chef\",\"cwd\":\"$cwd\",\"running\":$running,\"state_format\":$format,\"supervisor\":$said}]}" ;;
  resume-only|recover-change)
    case " $* " in *" --check "*) echo '{"code":"supported"}'; exit ;; esac
    if [ "$1" = resume-only ] && [ -e "$home/unfinished-$v" ]; then echo '{"code":"binding_unknown"}'; exit; fi
    [ "$1" != recover-change ] || rm -f "$home/unfinished-$v"
    if [ -n "$up" ]; then own; echo '{"code":"already_running","text":"t","attempt":"a1"}'; exit; fi
    if [ "$format" -gt "$reads" ]; then echo '{"code":"version_unsupported","text":"newer"}'; exit; fi
    if [ -e "$home/refuse-$v" ]; then
      [ -e "$home/late-$v" ] && ln -sfn "$(cd "$(dirname "$0")" && pwd -P)/kitchen" "$k/bin/kitchen"
      [ -e "$home/saves-$v" ] && echo "{\"version\":$reads,\"build\":\"$v\"}" > "$k/state.json"
      echo "{\"code\":\"$(cat "$home/refuse-$v")\",\"text\":\"$v says no\"}"; exit; fi
    ln -sfn "$(cd "$(dirname "$0")" && pwd -P)/kitchen" "$k/bin/kitchen"
    echo "{\"version\":$reads,\"build\":\"$v\"}" > "$k/state.json"; echo "$v" > "$home/up"
    echo '{"code":"resumed","text":"t","attempt":"a1"}' ;;
  status) [ -n "$up" ] || { echo "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open --resume in /work/chef" >&2; exit 1; }
    own; echo '{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle","ready":true,"alive":true}],"delivery":{"awaiting_release":null}}' ;;
  open) [ -z "$up" ] || own; echo "$v" > "$home/up" ;;
  start-delivery) own; echo '{"code":"released"}' ;;
  suspend) own; rm -f "$home/up" ;;
  *) own ;;
esac
"#;

const OPS: &str = r#""open","resume-only","start-delivery""#;

struct Fake {
    home: PathBuf,
    host: &'static str,
    b: Arc<KitchenBridge>,
    stop: Arc<Stop>,
    project: Project,
    _dir: tempfile::TempDir,
}

impl Fake {
    /// A stopped kitchen that build 39 served last, on a Mac where Yoke now runs build 40.
    fn on(host: &'static str) -> Fake {
        let rig = Rig::new();
        let uname = rig.dir.path().join("uname");
        fs::write(&uname, "#!/bin/sh\necho Linux\n").unwrap();
        fs::set_permissions(&uname, fs::Permissions::from_mode(0o755)).unwrap();
        let project = rig.project(host, "chef", "/work/chef");
        let home = fs::canonicalize(rig.dir.path()).unwrap();
        let Rig { dir, bridge } = rig;
        let stop = Arc::new(Stop::load(&home.join("stop")));
        let mut f = Fake {
            home,
            host,
            b: Arc::new(bridge),
            stop,
            project,
            _dir: dir,
        };
        f.stop
            .set_kitchens(Arc::clone(&f.b) as Arc<dyn crate::stop::Kitchens>);
        let old = f.build("39", 8, OPS);
        let new = f.build("40", 17, OPS);
        let runs = if host == LOCAL {
            new
        } else {
            // As worker setup leaves it: a shim that runs `bin/kitchen`, linked to the version.
            let root = f.home.join(".local/share/yoke-worker");
            fs::create_dir_all(root.join("bin")).unwrap();
            symlink("../kitchen/0.1.0-40/kitchen", root.join("bin/kitchen")).unwrap();
            let shim = format!(
                "#!/bin/sh\nexec '{}' \"$@\"\n",
                root.join("bin/kitchen").display()
            );
            f.program(&root.join("shim/kitchen"), &shim)
        };
        f.run(&runs);
        fs::create_dir_all(f.kitchen().join("bin")).unwrap();
        f.saved(r#"{"version":8}"#);
        f.link(&old);
        crate::kitchen_revive::keep_id(f.b.store().dir(), &f.project.kitchen, "i1").unwrap();
        f.project = f.b.store().get_project(&f.project.id).unwrap();
        f
    }
    fn program(&self, at: &Path, body: &str) -> String {
        fs::create_dir_all(at.parent().unwrap()).unwrap();
        fs::write(at, body).unwrap();
        fs::set_permissions(at, fs::Permissions::from_mode(0o755)).unwrap();
        at.to_str().unwrap().into()
    }
    fn script(&self, v: &str, reads: u64, ops: &str) -> String {
        BUILD
            .replace("@V@", v)
            .replace("@READS@", &reads.to_string())
            .replace("@OPS@", ops)
            .replace("@HOME@", &format!("'{}'", self.home.display()))
    }
    /// Yoke's own build `v`, where it keeps it on that Mac.
    fn build(&self, v: &str, reads: u64, ops: &str) -> String {
        let kept = if self.host == LOCAL {
            ".yoke"
        } else {
            ".local/share/yoke-worker"
        };
        let at = format!("{kept}/kitchen/0.1.0-{v}/kitchen");
        self.program(&self.home.join(at), &self.script(v, reads, ops))
    }
    /// The Kitchen Yoke runs on that Mac.
    fn run(&self, path: &str) {
        if self.host == LOCAL {
            self.b.set_tool("kitchen", Some(path)).unwrap();
        } else {
            self.b.know_kitchen_on(self.host, path);
        }
    }
    /// The Kitchen in the Settings of that Mac's own Yoke.
    fn choose(&self, path: Option<&str>) {
        let settings = crate::store::Store::new(crate::store::installed_dir(&self.home));
        let mut config = settings.load_config().unwrap();
        config.tools.kitchen = path.map(str::to_string);
        settings.save_config(&config).unwrap();
    }
    fn kitchen(&self) -> PathBuf {
        self.home.join(".kitchen/kitchens/i1")
    }
    fn link(&self, to: &str) {
        let link = self.kitchen().join("bin/kitchen");
        let _ = fs::remove_file(&link);
        symlink(to, link).unwrap();
    }
    fn served_by(&self) -> String {
        let to = fs::read_link(self.kitchen().join("bin/kitchen")).unwrap();
        to.to_str().unwrap().into()
    }
    fn saved(&self, state: &str) {
        fs::write(self.kitchen().join("state.json"), state).unwrap();
    }
    fn state(&self) -> String {
        fs::read_to_string(self.kitchen().join("state.json")).unwrap()
    }
    fn set(&self, file: &str, body: &str) {
        fs::write(self.home.join(file), body).unwrap();
    }
    fn unset(&self, file: &str) {
        fs::remove_file(self.home.join(file)).unwrap();
    }
    fn up(&self) -> Option<String> {
        let up = fs::read_to_string(self.home.join("up")).ok()?;
        Some(up.trim().into())
    }
    fn press(&self) -> Started {
        start(&self.b, &self.stop, &self.project.id)
    }
    /// The builds asked for `command`, in order, and none of the calls before.
    fn asked(&self, command: &str) -> Vec<String> {
        let log = fs::read_to_string(self.home.join("builds.log")).unwrap_or_default();
        log.lines()
            .filter_map(|l| l.split_once(' '))
            .filter(|(_, args)| args.split(' ').next() == Some(command))
            .map(|(v, _)| v.to_string())
            .collect()
    }
}

fn up() -> Started {
    Started::Up {
        attempt: Some("a1".into()),
    }
}

fn code(started: &Started) -> &str {
    match started {
        Started::Refused { code, .. } => code,
        other => panic!("not refused: {other:?}"),
    }
}

const HOSTS: [&str; 2] = [LOCAL, "box"];

#[test]
fn a_kitchen_changes_to_the_newer_build_when_yoke_starts_it() {
    for host in HOSTS {
        let f = Fake::on(host);
        assert_eq!(f.press(), up(), "{host}");
        assert_eq!(f.asked("resume-only"), ["40"], "{host}");
        assert_eq!(f.up().as_deref(), Some("40"));
        // Every call since goes to the build that serves it now.
        assert!(f.b.status(&f.project).unwrap().sous().is_some(), "{host}");
        assert!(f.asked("status").iter().all(|v| v == "40"), "{host}");
        // There is no way back once it has saved: refused now, it isn't tried with the old one.
        f.unset("up");
        f.set("refuse-40", "binding_unknown");
        assert_eq!(code(&f.press()), "binding_unknown", "{host}");
        assert_eq!(f.asked("resume-only"), ["40", "40"], "{host}");
    }
}

#[test]
fn a_kitchen_kept_on_a_build_without_resume_only_is_opened_again_with_that_build() {
    for host in HOSTS {
        let f = Fake::on(host);
        f.build("39", 8, r#""open""#);
        // What the newer build reads can't be told, so the kitchen stays on the older one.
        f.set("no-format", "");
        let k = &f.project.kitchen;
        assert_eq!(f.press(), Started::Unsupported, "{host}");
        assert_eq!(
            bring_back(&f.b, &f.stop, k, Some("i1")),
            Started::Up { attempt: None },
            "{host}"
        );
        assert_eq!(f.asked("open"), ["39"], "{host}");
        assert!(f.asked("resume-only").is_empty(), "{host}");
        assert_eq!(f.up().as_deref(), Some("39"), "{host}");
    }
}

#[test]
fn a_running_kitchen_stays_on_its_build_and_is_called_with_it() {
    for host in HOSTS {
        let f = Fake::on(host);
        f.set("up", "39");
        assert_eq!(f.press(), up(), "{host}");
        assert_eq!(f.asked("resume-only"), ["39"], "{host}");
        assert!(f.b.status(&f.project).unwrap().sous().is_some(), "{host}");
        assert!(f.asked("status").iter().all(|v| v == "39"), "{host}");
        f.b.suspend_kitchen(host, "i1").unwrap();
        assert_eq!(f.asked("suspend"), ["39"], "{host}");
        assert_eq!(f.state(), r#"{"version":8}"#, "{host}");
    }
}

#[test]
fn a_newer_build_that_refuses_saves_nothing_and_the_old_one_goes_on() {
    for host in HOSTS {
        // `late`: it fails after its checks, with the link its own already.
        for late in [false, true] {
            let f = Fake::on(host);
            f.set("refuse-40", "start_timed_out");
            if late {
                f.set("late-40", "");
            }
            // The old one can't start it either yet, so what the newer one left is seen.
            f.set("refuse-39", "runtime_missing");
            for again in 1..=2 {
                assert_eq!(code(&f.press()), "runtime_missing", "{host} {late}");
                assert_eq!(f.state(), r#"{"version":8}"#, "{host} {late}");
                let asked = f.asked("resume-only");
                assert_eq!(asked, ["40", "39"].repeat(again), "{host} {late}");
            }
            f.unset("refuse-39");
            assert_eq!(f.press(), up(), "{host} {late}");
            assert_eq!(f.up().as_deref(), Some("39"), "{host} {late}");
            assert!(f.served_by().contains("0.1.0-39"), "{host} {late}");
            assert!(f.b.status(&f.project).unwrap().sous().is_some(), "{host}");
        }
    }
}

#[test]
fn an_old_build_that_cant_bring_agents_back_leaves_the_newer_ones_answer() {
    for host in HOSTS {
        let f = Fake::on(host);
        f.build("39", 8, r#""open""#);
        f.set("refuse-40", "binding_unknown");
        assert_eq!(code(&f.press()), "binding_unknown", "{host}");
        assert_eq!(f.asked("resume-only"), ["40"], "{host}");
        assert_eq!(f.asked("open"), Vec::<String>::new(), "{host}");
        assert_eq!(f.state(), r#"{"version":8}"#, "{host}");
        f.unset("refuse-40");
        assert_eq!(f.press(), up(), "{host}");
    }
}

#[test]
fn no_other_build_is_asked_unless_the_refusal_is_the_newer_ones_own_and_left_nothing() {
    for host in HOSTS {
        for refusal in [
            "still_exiting",
            "survivor_unknown",
            "stopped",
            "binding_mismatch",
            "binding_unknown",
            "not_signed_in",
        ] {
            let f = Fake::on(host);
            f.set("refuse-40", refusal);
            assert_eq!(code(&f.press()), refusal, "{host}");
            assert_eq!(f.asked("resume-only"), ["40"], "{host} {refusal}");
        }
        let f = Fake::on(host);
        f.set("refuse-40", "start_timed_out");
        f.set("saves-40", "");
        assert_eq!(code(&f.press()), "start_timed_out", "{host}");
        assert_eq!(f.asked("resume-only"), ["40"], "{host}: it saved");
    }
}

#[test]
fn a_kitchen_the_persons_own_kitchen_runs_is_never_moved() {
    for host in HOSTS {
        for running in [true, false] {
            let f = Fake::on(host);
            let theirs = f.program(&f.home.join("theirs/kitchen"), &f.script("own", 8, OPS));
            f.link(&theirs);
            if running {
                f.set("up", "own");
            }
            assert_eq!(f.press(), up(), "{host} {running}");
            assert_eq!(f.asked("resume-only"), ["own"], "{host} {running}");
            assert_eq!(f.up().as_deref(), Some("own"), "{host} {running}");
            assert_eq!(f.served_by(), theirs, "{host} {running}");
        }
    }
}

/// Another Mac, where Yoke found build `found`, not one of its own, and the Settings there name it.
/// Build 39, in Yoke's folder or, with `theirs`, another of the person's, ran the stopped kitchen
/// last.
fn found_there(found: &str, theirs: bool) -> Fake {
    let f = Fake::on("box");
    let at = f.program(&f.home.join("found/kitchen"), &f.script(found, 17, OPS));
    f.run(&at);
    f.choose(Some(&at));
    if theirs {
        f.link(&f.program(&f.home.join("older/kitchen"), &f.script("39", 8, OPS)));
    }
    f
}

#[test]
fn a_start_from_another_mac_uses_the_newer_kitchen_found_there() {
    for theirs in [false, true] {
        let f = found_there("41", theirs);
        assert_eq!(f.press(), up(), "{theirs}");
        assert_eq!(f.asked("resume-only"), ["41"], "{theirs}");
        assert!(f.served_by().ends_with("/found/kitchen"), "{theirs}");
        // So the Kitchen that Mac's own Yoke calls is the one that can stop them.
        f.b.suspend_kitchen("box", "i1").unwrap();
        assert_eq!(f.asked("suspend"), ["41"], "{theirs}");
        assert_eq!(f.up(), None, "{theirs}");
    }
}

#[test]
fn a_newer_kitchen_found_there_that_cant_start_them_leaves_them_to_the_older_one() {
    for theirs in [false, true] {
        let f = found_there("41", theirs);
        let by = f.served_by();
        f.set("refuse-41", "start_timed_out");
        f.set("late-41", "");
        assert_eq!(f.press(), up(), "{theirs}");
        assert_eq!(f.asked("resume-only"), ["41", "39"], "{theirs}");
        assert_eq!(f.served_by(), by, "{theirs}");
        // What it did save can't be read by the older one, which isn't asked then.
        let f = found_there("41", theirs);
        f.set("refuse-41", "start_timed_out");
        f.set("saves-41", "");
        assert_eq!(code(&f.press()), "start_timed_out", "{theirs}");
        assert_eq!(f.asked("resume-only"), ["41"], "{theirs}");
    }
}

#[test]
fn agents_running_on_an_older_kitchen_than_the_one_found_there_stay_on_it() {
    for theirs in [false, true] {
        let f = found_there("41", theirs);
        let by = f.served_by();
        f.set("up", "39");
        assert_eq!(f.press(), up(), "{theirs}");
        assert_eq!(f.asked("resume-only"), ["39"], "{theirs}");
        assert_eq!((f.up().as_deref(), f.served_by()), (Some("39"), by));
    }
}

#[test]
fn a_kitchen_found_there_that_isnt_known_to_be_newer_is_not_tried() {
    for theirs in [false, true] {
        for found in ["38", "39", "local"] {
            let f = found_there(found, theirs);
            let by = f.served_by();
            assert_eq!(f.press(), up(), "{found} {theirs}");
            assert_eq!(f.asked("resume-only"), ["39"], "{found} {theirs}");
            assert_eq!(f.served_by(), by, "{found} {theirs}");
        }
    }
}

#[test]
fn a_start_from_another_mac_moves_only_to_the_kitchen_that_macs_settings_name() {
    let (stays, moves) = (["39"], ["41"]);
    for theirs in [false, true] {
        for (chosen, used) in [
            ("the found one", moves),
            ("a link to it", moves),
            ("none", stays),
            ("the older one", stays),
            ("a link to the older one", stays),
            ("two links to the older one", stays),
            ("a copy of the older one", stays),
            ("a script that runs the older one", stays),
            ("a third, newer still", stays),
            ("one that is gone", stays),
        ] {
            let f = found_there("41", theirs);
            let by = f.served_by();
            let found = f.home.join("found/kitchen");
            let link = |name: &str, to: &str| {
                let at = f.home.join(name);
                symlink(to, &at).unwrap();
                at.to_str().unwrap().to_string()
            };
            let other = |body: &str| f.program(&f.home.join("other/kitchen"), body);
            let named = match chosen {
                "the found one" => found.to_str().unwrap().into(),
                "a link to it" => link("one", found.to_str().unwrap()),
                "the older one" => by.clone(),
                "a link to the older one" => link("one", &by),
                "two links to the older one" => link("two", &link("one", &by)),
                "a copy of the older one" => other(&f.script("39", 8, OPS)),
                "a script that runs the older one" => {
                    other(&format!("#!/bin/sh\nexec '{by}' \"$@\"\n"))
                }
                "a third, newer still" => other(&f.script("42", 17, OPS)),
                "one that is gone" => "/gone/kitchen".into(),
                _ => String::new(),
            };
            f.choose(Some(&named).filter(|n| !n.is_empty()).map(String::as_str));
            assert_eq!(f.press(), up(), "{chosen} {theirs}");
            assert_eq!(f.asked("resume-only"), used, "{chosen} {theirs}");
            // Where nothing can move, no Kitchen is asked for its version either.
            assert_eq!(
                f.asked("--version").is_empty(),
                used == stays,
                "{chosen} {theirs}"
            );
        }
    }
}

#[test]
fn agents_saved_by_a_newer_build_than_yoke_has_are_left_alone() {
    for host in HOSTS {
        let f = Fake::on(host);
        let newer = r#"{"version":18,"build":"41"}"#;
        f.saved(newer);
        assert_eq!(code(&f.press()), "version_unsupported", "{host}");
        assert_eq!(f.asked("resume-only"), Vec::<String>::new(), "{host}");
        assert_eq!(f.state(), newer, "{host}");
    }
}

#[test]
fn what_yoke_cant_tell_keeps_a_kitchen_on_its_build() {
    for host in HOSTS {
        // No saved format.
        let f = Fake::on(host);
        f.set("no-format", "");
        assert_eq!(f.press(), up(), "{host}");
        assert_eq!(f.asked("resume-only"), ["39"], "{host}");
        // Another build saved it last than the one its link names.
        let f = Fake::on(host);
        f.saved(r#"{"version":8,"build":"38"}"#);
        assert_eq!(f.press(), up(), "{host}");
        assert_eq!(f.asked("resume-only"), ["39"], "{host}");
        // The build it is on can't be noted first.
        let f = Fake::on(host);
        fs::write(f.b.store().dir().join("kitchen-builds.json"), "{").unwrap();
        assert_eq!(f.press(), up(), "{host}");
        assert_eq!(f.asked("resume-only"), ["39"], "{host}");
    }
}

#[test]
fn a_kitchen_chosen_in_settings_is_used_as_before() {
    let f = Fake::on(LOCAL);
    let chosen = f.program(&f.home.join("chosen/kitchen"), &f.script("mine", 17, OPS));
    f.run(&chosen);
    assert_eq!(f.press(), up());
    assert_eq!(f.asked("resume-only"), ["mine"]);
}

#[test]
fn a_kitchen_called_by_an_id_yoke_never_saved_gets_its_own_build() {
    for host in HOSTS {
        let f = Fake::on(host);
        f.set("up", "39");
        f.b.kitchen_call(host, "i1", &["status"]).unwrap();
        // A call that a Stop can end finds it too.
        f.b.kitchen_call_until(host, "i1", &["status"], &|| false)
            .unwrap();
        assert_eq!(f.asked("status"), ["39", "39"], "{host}");
    }
}

#[test]
fn a_scheduled_check_without_an_id_uses_the_build_of_the_one_running_in_its_folder() {
    for host in HOSTS {
        for (running, stopped) in [("40", "39"), ("39", "40")] {
            let f = Fake::on(host);
            let work = f.home.join("work");
            let other = f.home.join(".kitchen/kitchens/i0/bin");
            fs::create_dir_all(&work).unwrap();
            fs::create_dir_all(&other).unwrap();
            let at = |v: &str| f.served_by().replace("0.1.0-39", &format!("0.1.0-{v}"));
            symlink(at(stopped), other.join("kitchen")).unwrap();
            f.link(&at(running));
            f.set("up", running);
            f.set("cwd", work.to_str().unwrap());
            f.b.publish_keep_busy(host).unwrap();
            let keep = crate::keep_busy::keep_line(work.to_str().unwrap(), "sous", None);
            let _ =
                f.b.run_script(host, &format!("cd '{}'\n{keep}", work.display()));
            let asked = f.asked("schedule");
            assert!(
                !asked.is_empty() && asked.iter().all(|v| v == running),
                "{host} {running}: {asked:?}"
            );
        }
    }
}

#[test]
fn a_terminal_line_and_a_scheduled_check_use_the_build_that_serves_the_kitchen() {
    for host in HOSTS {
        let f = Fake::on(host);
        f.set("up", "39");
        let by = f.served_by();
        let k = &f.project.kitchen;
        assert_eq!(f.b.kitchen_program(k).unwrap(), by, "{host}");
        let line = crate::agents::attach_command(&f.b, &f.project, "eng-2").unwrap();
        assert!(line.contains(&by), "{host}: {line}");
        f.b.publish_keep_busy(host).unwrap();
        let keep = crate::keep_busy::keep_line("/work/chef", "sous", Some("i1"));
        let _ = f.b.run_script(host, &keep).unwrap();
        let asked = f.asked("--kitchen-id");
        assert!(
            !asked.is_empty() && asked.iter().all(|v| v == "39"),
            "{host}: {asked:?}"
        );
    }
}

#[test]
fn recovery_uses_the_selected_builds_capabilities_and_keeps_its_conversation() {
    let recovery = format!("{OPS},\"recover-change\"");
    for host in HOSTS {
        for (selected, supports, running) in [
            ("40", true, false),
            ("40", false, false),
            ("39", true, false),
            ("39", true, true),
        ] {
            let f = Fake::on(host);
            let other = if selected == "40" { "39" } else { "40" };
            f.build(
                selected,
                if selected == "40" { 17 } else { 8 },
                if supports { &recovery } else { OPS },
            );
            f.build(
                other,
                if other == "40" { 17 } else { 8 },
                if supports { OPS } else { &recovery },
            );
            if running {
                f.set("up", selected);
            } else if selected == "39" {
                // Without the saved format, main keeps the serving build rather than migrating.
                f.set("no-format", "");
            }
            f.set(&format!("unfinished-{selected}"), "");
            if running {
                assert!(can_recover_change(&f.b, &f.project.kitchen).unwrap());
            }
            let before = f.state();
            let started = f.press();
            if supports {
                assert_eq!(started, up(), "{host} {selected}");
                assert_eq!(
                    f.asked("recover-change"),
                    vec![selected; if running { 2 } else { 1 }],
                    "{host} {selected}"
                );
                assert_eq!(f.up().as_deref(), Some(selected));
            } else {
                assert_eq!(code(&started), "binding_unknown", "{host} {selected}");
                assert!(f.asked("recover-change").is_empty());
                assert_eq!(f.state(), before);
            }
            assert_eq!(f.asked("open"), Vec::<String>::new());
        }
    }
}
