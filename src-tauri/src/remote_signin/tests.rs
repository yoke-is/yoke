use super::*;
use crate::bridge::tests::Rig;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

/// Stands in for Claude Code on the other Mac. It holds no real login. `play` says how its sign-in
/// goes, and `new-who` whom it signs in (an email and an organization). Its words are Claude
/// Code 2.1.358's.
const STAND_IN: &str = r#"#!/bin/sh
home=$(dirname "$0")
echo "$* dir=$CLAUDE_CONFIG_DIR key=$ANTHROPIC_API_KEY token=$CLAUDE_CODE_OAUTH_TOKEN" >> "$home/claude.log"
play=$(cat "$home/play" 2>/dev/null)
who=${CLAUDE_CONFIG_DIR:-$home/own}/who
case "$*" in
  "auth status"|"auth status --json")
    if [ -e "$who" ] && [ "$play" != locked ] && [ "$play $*" != "unusable auth status" ]; then
      read -r email org < "$who"
      [ -e "${who%/who}/noemail" ] && email=
      printf '{\n  "loggedIn": true,\n  "authMethod": "claude.ai",\n  "email": "%s",\n  "orgId": "%s",\n  "orgName": "Pat, and Co"\n}\n' "$email" "$org"
    else printf '{\n  "loggedIn": false\n}\n'; exit 1; fi ;;
  "auth login --claudeai")
    [ -t 0 ] || { echo "no terminal" >&2; exit 3; }
    "$BROWSER" "https://claude.com/cai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A5%2Fcallback"
    open "https://claude.com/share/also-not-opened"
    echo "Opening browser to sign in…"
    echo "If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&state=st4te"
    printf 'Paste code here if prompted > '
    read -r code
    [ "$code" = "good#st4te" ] || { echo "Login failed: Invalid code"; exit 1; }
    cp "$home/new-who" "$who"
    echo secret-login > "$CLAUDE_CONFIG_DIR/.credentials.json"
    echo '{"oauthAccount":{"accountUuid":"u-new"}}' > "$CLAUDE_CONFIG_DIR/.claude.json"
    echo "Login successful." ;;
  *) exit 64 ;;
esac
"#;

struct Mac {
    dir: tempfile::TempDir,
    b: Arc<KitchenBridge>,
    stop: Arc<Stop>,
    signins: RemoteSignins,
}

/// The other Mac, `box`, signed in as `own@example.com`, with another login named in its Kitchen.
fn mac() -> Mac {
    let rig = Rig::new();
    let d = rig.dir.path();
    let exec = |name: &str, body: &str| {
        fs::write(d.join(name), body).unwrap();
        fs::set_permissions(d.join(name), fs::Permissions::from_mode(0o755)).unwrap();
    };
    exec("claude", STAND_IN);
    exec(
        "security",
        "#!/bin/sh\necho \"$*\" >> \"$(dirname \"$0\")/security.log\"\n",
    );
    exec(
        "open",
        "#!/bin/sh\necho \"$*\" >> \"$(dirname \"$0\")/opened.log\"\n",
    );
    fs::write(d.join("kitchen-accounts"), "").unwrap();
    fs::write(d.join("new-who"), "new@example.com org-new\n").unwrap();
    for (dir, who) in [
        ("own", "own@example.com org-own"),
        ("spare", "spare@example.com org-spare"),
    ] {
        fs::create_dir_all(d.join(dir)).unwrap();
        fs::write(d.join(dir).join("who"), format!("{who}\n")).unwrap();
    }
    fs::create_dir_all(d.join(".kitchen")).unwrap();
    let config = json!({"theme": "dark", "accounts": {"spare": {
        "launcher": ["/usr/bin/env", format!("CLAUDE_CONFIG_DIR={}", d.join("spare").display())]}}});
    fs::write(d.join(".kitchen/kitchen.json"), config.to_string()).unwrap();
    fs::set_permissions(
        d.join(".kitchen/kitchen.json"),
        fs::Permissions::from_mode(0o600),
    )
    .unwrap();
    let trusted = json!({"hasTrustDialogAccepted": true});
    let own = json!({"hasCompletedOnboarding": true, "oauthAccount": {"emailAddress": "own@example.com"},
        "projects": {"/work": trusted, "/work/chef": trusted, "/work/che": trusted, "/elsewhere": trusted, "/work/chef/sub": trusted}});
    fs::write(d.join(".claude.json"), own.to_string()).unwrap();
    rig.project("box", "chef", "/work/chef");
    let stop = Arc::new(Stop::load(rig.bridge.store().dir()));
    let Rig { dir, bridge } = rig;
    Mac {
        dir,
        b: Arc::new(bridge),
        stop,
        signins: RemoteSignins::default(),
    }
}

impl Mac {
    fn at(&self, p: &str) -> PathBuf {
        self.dir.path().join(p)
    }
    fn text(&self, p: &str) -> String {
        fs::read_to_string(self.at(p)).unwrap_or_default()
    }
    fn put(&self, p: &str, text: &str) {
        fs::write(self.at(p), text).unwrap();
    }
    fn begin(&self) {
        let first = self
            .signins
            .start(Arc::clone(&self.b), Arc::clone(&self.stop), None, "box");
        assert_eq!(first.unwrap(), Signin::Starting { provider: "claude" });
    }
    fn until(&self, what: &str, is: impl Fn(&Signin) -> bool) -> Signin {
        let from = Instant::now();
        loop {
            let s = self.signins.poll();
            if is(&s) {
                return s;
            }
            assert!(
                from.elapsed() < Duration::from_secs(60),
                "{what}: still {s:?}"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    fn link(&self) -> String {
        match self.until("its link", |s| !matches!(s, Signin::Starting { .. })) {
            Signin::Open { url, .. } => url,
            s => panic!("no link: {s:?}"),
        }
    }
    fn end(&self) -> Signin {
        self.until("its end", |s| {
            matches!(s, Signin::SavedThere { .. } | Signin::Failed { .. })
        })
    }
    fn failed(&self) -> String {
        match self.end() {
            Signin::Failed { message, .. } => message,
            s => panic!("not failed: {s:?}"),
        }
    }
    fn folders(&self) -> Vec<PathBuf> {
        let root = self.at("Library/Application Support/is.yoke.app/remote-logins");
        fs::read_dir(root).map_or(vec![], |d| d.map(|e| e.unwrap().path()).collect())
    }
    fn mode(&self, p: &Path) -> u32 {
        fs::metadata(p).unwrap().permissions().mode() & 0o777
    }
    /// Nothing is left of a sign-in: `kitchen.json` byte for byte as it was, and no folder.
    fn untouched(&self, was: &str) {
        assert_eq!(self.text(".kitchen/kitchen.json"), was);
        assert_eq!(self.folders(), Vec::<PathBuf>::new());
    }
}

#[test]
fn a_finished_sign_in_is_a_login_the_mover_would_pick() {
    let m = mac();
    m.begin();
    assert_eq!(
        m.link(),
        "https://claude.com/cai/oauth/authorize?code=true&state=st4te"
    );
    m.signins.code(" good#st4te\n").unwrap();
    assert_eq!(
        m.end(),
        Signin::SavedThere {
            host: "box".into(),
            logins: 3
        }
    );

    let folders = m.folders();
    assert_eq!(folders.len(), 1);
    let dir = folders[0].to_str().unwrap().to_string();
    let id = folders[0].file_name().unwrap().to_str().unwrap();
    assert_eq!(m.mode(&folders[0]), 0o700);
    assert!(
        !folders[0].join("yoke-signin").exists(),
        "what ran the sign-in is gone"
    );
    let config = m.text(".kitchen/kitchen.json");
    let v: Value = serde_json::from_str(&config).unwrap();
    assert_eq!(v["theme"], "dark");
    assert!(
        v["accounts"]["spare"]["launcher"].is_array(),
        "the other login stays"
    );
    assert_eq!(
        v["accounts"][id],
        json!({"launcher": ["/usr/bin/env", "YOKE_ACCOUNT_LAUNCHED=1", format!("CLAUDE_CONFIG_DIR={dir}")], "config_dir": dir})
    );
    assert_eq!(m.mode(&m.at(".kitchen/kitchen.json")), 0o600);

    // The mover's own read, afresh.
    let mover = Remote::new(&m.b, &m.stop, "box", None);
    let (_, accounts, _) = mover.read().unwrap();
    let new = accounts.iter().find(|a| a.view.account.id == id).unwrap();
    assert_eq!(mover.signed_in(&new.view), Some(SignIn::In));

    // It has that Mac's own answers for the person's project there, and no others.
    let answers = fs::read_to_string(folders[0].join(".claude.json")).unwrap();
    let trusted = json!({"hasTrustDialogAccepted": true});
    assert_eq!(
        serde_json::from_str::<Value>(&answers).unwrap(),
        json!({"oauthAccount": {"accountUuid": "u-new"}, "hasCompletedOnboarding": true,
            "projects": {"/work": trusted, "/work/chef": trusted}})
    );
    assert_eq!(m.mode(&folders[0].join(".claude.json")), 0o600);

    // No page opened on that Mac, and no other login was signed out or deleted.
    assert_eq!(m.text("opened.log"), "");
    assert_eq!(m.text("security.log"), "");
    assert!(!m.text("claude.log").contains("logout"));
    // The code reached Claude through the terminal alone, and no file here has it or the email.
    for f in walk(m.dir.path()) {
        let text = String::from_utf8_lossy(&fs::read(&f).unwrap_or_default()).into_owned();
        let stands_in =
            ["claude", "new-who", "who"].contains(&f.file_name().unwrap().to_str().unwrap());
        assert!(
            stands_in
                || !(text.contains("good#")
                    || text.contains("st4te")
                    || text.contains("new@example.com")),
            "{f:?}"
        );
    }
}

fn walk(d: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(d) else {
        return vec![];
    };
    entries
        .flatten()
        .flat_map(|e| {
            if e.path().is_dir() {
                walk(&e.path())
            } else {
                vec![e.path()]
            }
        })
        .collect()
}

#[test]
fn a_login_that_mac_already_has_is_refused_and_leaves_nothing() {
    for (who, refused) in [
        ("own@example.com org-own", true),
        ("Spare@Example.com org-spare", true),
        // One person's other organization is another login, with limits of its own.
        ("own@example.com org-team", false),
    ] {
        let m = mac();
        let was = m.text(".kitchen/kitchen.json");
        m.put("new-who", &format!("{who}\n"));
        m.begin();
        m.link();
        let dir = m.folders()[0].clone();
        m.signins.code("good#st4te").unwrap();
        if !refused {
            assert_eq!(
                m.end(),
                Signin::SavedThere {
                    host: "box".into(),
                    logins: 3
                },
                "{who}"
            );
            continue;
        }
        assert_eq!(m.failed(), "box already has that Claude login, so adding it again would gain nothing. Start again and sign in with another account.");
        m.untouched(&was);
        // Only the item named after the new folder is deleted from the Keychain.
        let service = crate::spend::claude_service(dir.to_str().unwrap());
        assert_eq!(
            m.text("security.log"),
            format!("delete-generic-password -s {service}\n")
        );
        assert!(m.at("own/who").exists() && m.at("spare/who").exists());
    }
}

#[test]
fn a_login_only_one_kitchen_there_keeps_is_found_too() {
    let elsewhere = r#"["/bin/sh", "-c", "exec env CLAUDE_CONFIG_DIR=$HOME/x \"$@\"", "sh"]"#;
    let kept = ".kitchen/kitchens/k2/accounts/pat's";
    // The last has no folder in any kitchen, so it is asked as it is.
    for (launcher, folder) in [(r#"["/usr/bin/env"]"#, kept), (elsewhere, "x")] {
        let m = mac();
        let config = format!(r#"{{"accounts": {{"pat's": {{"launcher": {launcher}}}}}}}"#);
        m.put(".kitchen/kitchen.json", &config);
        for dir in [".kitchen/kitchens/k1", ".kitchen/kitchens/k3", folder] {
            fs::create_dir_all(m.at(dir)).unwrap();
        }
        m.put(&format!("{folder}/who"), "new@example.com org-new\n");
        m.begin();
        m.link();
        m.signins.code("good#st4te").unwrap();
        assert!(m.failed().contains("already has that Claude login"));
    }
}

#[test]
fn a_sign_in_that_fails_leaves_nothing() {
    let cases = [
        ("", "bad", "Claude's sign-in ended before it finished. Start it again."),
        ("unusable", "good#st4te", "Yoke couldn't use the new login on box. Start the sign-in again."),
        ("locked", "good#st4te", "Claude on box didn't keep the sign-in. Its Keychain may be locked: log in at that Mac's screen, then try again."),
    ];
    for (play, code, says) in cases {
        let m = mac();
        let was = m.text(".kitchen/kitchen.json");
        m.put("play", play);
        m.begin();
        m.link();
        m.signins.code(code).unwrap();
        assert_eq!(m.failed(), says);
        if play == "unusable" {
            // The entry was added and taken out again: the same settings, laid out afresh.
            let now = m.text(".kitchen/kitchen.json");
            let value = |t: &str| serde_json::from_str::<Value>(t).unwrap();
            assert_eq!(value(&now), value(&was));
            m.untouched(&now);
        } else {
            m.untouched(&was);
        }
        assert!(
            m.signins.code("good#st4te").is_err(),
            "it takes no code once over"
        );
    }
}

#[test]
fn cancel_and_stop_end_the_sign_in_there_and_leave_nothing() {
    for by_stop in [false, true] {
        let m = mac();
        let was = m.text(".kitchen/kitchen.json");
        m.begin();
        m.link();
        let pid = fs::read_to_string(m.folders()[0].join("yoke-signin/pid")).unwrap();
        let pid: i32 = pid.lines().next().unwrap().parse().unwrap();
        // SAFETY: signal 0 only asks whether the process is there.
        let runs = || unsafe { libc::kill(pid, 0) } == 0;
        assert!(runs(), "Claude's sign-in runs there");
        if by_stop {
            m.stop.stop("test");
            assert_eq!(m.failed(), "The sign-in was stopped.");
        } else {
            m.signins.cancel();
            assert_eq!(m.signins.poll(), Signin::Idle);
        }
        let from = Instant::now();
        while runs() || !m.folders().is_empty() {
            assert!(from.elapsed() < Duration::from_secs(30), "still there");
            std::thread::sleep(Duration::from_millis(50));
        }
        m.untouched(&was);
    }
}

#[test]
fn an_old_kitchen_or_no_claude_there_is_said_before_anyone_signs_in() {
    let m = mac();
    let was = m.text(".kitchen/kitchen.json");
    fs::remove_file(m.at("kitchen-accounts")).unwrap();
    m.begin();
    assert_eq!(
        m.failed(),
        "The Kitchen on box is too old to start agents on a second login. Update it there first."
    );
    assert_eq!(m.text("claude.log"), "", "Claude never ran");
    m.untouched(&was);

    // Said from that Mac's answer: with the stand-in gone, its PATH could reach a real Claude here.
    let run = Run::new(Signin::Idle);
    let job = Job {
        b: &m.b,
        stop: &m.stop,
        me: None,
        host: "box",
        run: &run,
    };
    assert_eq!(
        job.compared("missing"),
        Err("Claude Code isn't on box. Install it there, then try again.".to_string())
    );
}

#[test]
fn a_kitchen_json_that_cant_be_read_is_never_written_over() {
    let m = mac();
    m.put(".kitchen/kitchen.json", "{ not json");
    m.begin();
    assert_eq!(
        m.failed(),
        "Yoke couldn't read or change the list of accounts on box, which is its kitchen.json."
    );
    m.untouched("{ not json");
}

#[test]
fn a_host_that_isnt_the_persons_is_refused() {
    let m = mac();
    let r = m
        .signins
        .start(Arc::clone(&m.b), Arc::clone(&m.stop), None, "other");
    assert!(matches!(r, Err(BridgeError::Invalid(_))));
    assert_eq!(m.signins.poll(), Signin::Idle);
}

#[test]
fn an_unfinished_sign_in_an_hour_old_goes_at_the_next_one_and_a_finished_login_stays() {
    let m = mac();
    let root = m.at("Library/Application Support/is.yoke.app/remote-logins");
    let mut config = m.text(".kitchen/kitchen.json");
    const LEFT: &str = "01j00000000000000000000001";
    const LEFT_NAMED: &str = "01j00000000000000000000002";
    const YOUNG: &str = "01j00000000000000000000003";
    const FINISHED: &str = "01j00000000000000000000004";
    for (name, unfinished, old, named) in [
        (LEFT, true, true, false),
        (LEFT_NAMED, true, true, true),
        (YOUNG, true, false, false),
        (FINISHED, false, true, true),
        // Not folders Yoke made: neither deleted nor read as part of a script.
        ("someone-elses", true, true, false),
        ("some one's $HOME folder", true, true, false),
    ] {
        fs::create_dir_all(root.join(name)).unwrap();
        if unfinished {
            let marker = root.join(name).join("yoke-signin");
            fs::create_dir(&marker).unwrap();
            if old {
                let touched = std::process::Command::new("touch")
                    .args(["-t", "202601010000"])
                    .arg(marker)
                    .status();
                assert!(touched.unwrap().success());
            }
        }
        if named {
            config = with_login(&config, name, Some(json!({"launcher": ["/usr/bin/env", format!("CLAUDE_CONFIG_DIR={}", root.join(name).display())]}))).unwrap();
        }
    }
    m.put(".kitchen/kitchen.json", &config);
    m.begin();
    m.link();
    let mut names: Vec<_> = m
        .folders()
        .iter()
        .map(|f| f.file_name().unwrap().to_str().unwrap().to_string())
        .collect();
    names.sort();
    assert_eq!(
        names.len(),
        5,
        "the new sign-in's own folder too: {names:?}"
    );
    assert_eq!(names[..2], [YOUNG, FINISHED]);
    assert_eq!(names[3..], ["some one's $HOME folder", "someone-elses"]);
    let v: Value = serde_json::from_str(&m.text(".kitchen/kitchen.json")).unwrap();
    let mut entries: Vec<_> = v["accounts"].as_object().unwrap().keys().cloned().collect();
    entries.sort();
    assert_eq!(entries, [FINISHED, "spare"]);
    m.signins.cancel();
}

/// A login Yoke added on `m`'s Mac: its ID and its folder.
fn added_login(m: &Mac) -> (String, PathBuf) {
    m.begin();
    m.link();
    m.signins.code("good#st4te").unwrap();
    m.end();
    let id = list(&m.b, &m.stop).unwrap()[0].added[0].id.clone();
    (id, m.folders()[0].clone())
}

/// An agent paused on the login `account`, as that Mac's Kitchen lists it; none when empty.
fn kitchen_lists(m: &Mac, account: &str) {
    let status = json!({"kitchen_id": "i1", "agents": [{"name": "eng1", "role": "eng", "state": "paused", "active": null, "account": account}]});
    m.put(
        "kitchen-hook",
        &format!("case \"$1\" in\n  status) echo '{status}' ;;\n  *) exit 99 ;;\nesac\n"),
    );
}

#[test]
fn a_paused_agents_login_stays_and_so_does_one_yoke_cant_check() {
    let m = mac();
    let (id, dir) = added_login(&m);
    let why = |m: &Mac| remove(&m.b, &m.stop, "box", &id).unwrap_err().to_string();
    kitchen_lists(&m, &id);
    assert!(
        why(&m).contains("An agent on box is using that login."),
        "{}",
        why(&m)
    );
    // Nor does the next sign-in sweep it, though its own never finished.
    let marker = dir.join("yoke-signin");
    fs::create_dir(&marker).unwrap();
    assert!(std::process::Command::new("touch")
        .args(["-t", "202601010000"])
        .arg(&marker)
        .status()
        .unwrap()
        .success());
    m.put("new-who", "third@example.com org-third\n");
    m.begin();
    m.link();
    m.signins.cancel();
    assert!(marker.exists());
    m.put(
        "kitchen-hook",
        "case \"$1\" in\n  status) exit 1 ;;\n  *) exit 99 ;;\nesac\n",
    );
    assert!(
        why(&m).contains("couldn't check whether agents on box are using that login"),
        "{}",
        why(&m)
    );
    assert!(m.text(".kitchen/kitchen.json").contains(&id) && dir.exists());
}

/// The Kitchen there puts an agent on the new login as soon as `kitchen.json` names it, but `status`
/// lists it only while `when` holds in the shell, with that login's ID in `$id`.
fn agent_takes_the_new_login(m: &Mac, when: &str) {
    let hook = r#"id=$(ls "$HOME/Library/Application Support/is.yoke.app/remote-logins" 2>/dev/null)
case "$1" in
  status) WHEN || exit 99
    echo '{"kitchen_id":"i1","agents":[{"name":"eng1","role":"eng","state":"paused","active":null,"account":"'"$id"'"}]}' ;;
  *) exit 99 ;;
esac
"#;
    m.put("kitchen-hook", &hook.replace("WHEN", when));
}

#[test]
fn a_failed_sign_in_keeps_a_login_an_agent_already_took_until_it_is_free() {
    let used = "An agent on box is using that login.";
    let unknown = "Yoke couldn't check whether agents on box are using that login, so it kept it.";
    for (when, why) in [
        (
            r#"[ -n "$id" ] && grep -q "$id" "$HOME/.kitchen/kitchen.json""#,
            used,
        ),
        // It started just before the entry was out, so only the second look sees it.
        (
            r#"[ -n "$id" ] && ! grep -q "$id" "$HOME/.kitchen/kitchen.json""#,
            used,
        ),
        // Not known: the Kitchen doesn't answer.
        ("exit 1", unknown),
    ] {
        let m = mac();
        m.put("play", "unusable");
        agent_takes_the_new_login(&m, when);
        m.begin();
        m.link();
        m.signins.code("good#st4te").unwrap();
        let said = m.failed();
        assert_eq!(said, format!("Yoke couldn't use the new login on box. Start the sign-in again. {why} Yoke finishes removing the login at the next sign-in on box."));
        let dir = m.folders().pop().expect("its folder stays");
        let id = dir.file_name().unwrap().to_str().unwrap().to_string();
        assert!(dir.join(".credentials.json").exists());
        assert_eq!(m.text("security.log"), "", "its saved login stays");
        let v: Value = serde_json::from_str(&m.text(".kitchen/kitchen.json")).unwrap();
        assert_eq!(
            v["accounts"][&id]["config_dir"],
            dir.to_str().unwrap(),
            "{when}"
        );

        // Free again: the very next sign-in takes it away.
        fs::remove_file(m.at("kitchen-hook")).unwrap();
        m.put("play", "");
        m.begin();
        m.link();
        m.signins.cancel();
        assert!(!dir.exists());
        assert!(!m.text(".kitchen/kitchen.json").contains(&id));
    }
}

#[test]
fn a_removal_that_couldnt_begin_promises_nothing() {
    let m = mac();
    let (id, dir) = added_login(&m);
    m.put("touch", "#!/bin/sh\nexit 1\n");
    fs::set_permissions(m.at("touch"), fs::Permissions::from_mode(0o755)).unwrap();
    match remove(&m.b, &m.stop, "box", &id) {
        Err(BridgeError::Invalid(why)) => {
            assert_eq!(why, "Yoke couldn't remove the login on box. Try again.")
        }
        r => panic!("{r:?}"),
    }
    assert!(dir.join(".credentials.json").exists());
    assert!(m.text(".kitchen/kitchen.json").contains(&id));
    fs::remove_file(m.at("touch")).unwrap();
    remove(&m.b, &m.stop, "box", &id).unwrap();
    assert!(!dir.exists());
}

#[test]
fn a_removal_cut_short_is_finished_at_the_next_sign_in() {
    let m = mac();
    let (id, dir) = added_login(&m);
    let rm = "#!/bin/sh\nexit 1\n";
    m.put("rm", rm);
    fs::set_permissions(m.at("rm"), fs::Permissions::from_mode(0o755)).unwrap();
    let why = remove(&m.b, &m.stop, "box", &id).unwrap_err().to_string();
    assert!(
        why.contains("Yoke finishes removing the login at the next sign-in on box."),
        "{why}"
    );
    assert!(dir.exists());
    fs::remove_file(m.at("rm")).unwrap();
    m.begin();
    m.link();
    m.signins.cancel();
    assert!(!dir.exists());
}

#[test]
fn a_folder_stays_while_its_entry_cant_go() {
    let m = mac();
    m.put(".kitchen/kitchen.json", "{ 01j00000000000000000000001");
    let dir =
        m.at("Library/Application Support/is.yoke.app/remote-logins/01j00000000000000000000001");
    fs::create_dir_all(&dir).unwrap();
    let run = Run::new(Signin::Idle);
    let job = Job {
        b: &m.b,
        stop: &m.stop,
        me: None,
        host: "box",
        run: &run,
    };
    assert!(job.undo("01j00000000000000000000001", "").is_err());
    assert!(dir.exists());
}

#[test]
fn another_login_that_cant_say_whose_it_is_stops_the_sign_in() {
    let m = mac();
    let was = m.text(".kitchen/kitchen.json");
    // Signed in, with no email.
    m.put("spare/who", " org-spare\n");
    m.put("spare/noemail", "");
    m.begin();
    let why = "The login named spare in that Mac's kitchen.json can't say whose it is, so Yoke couldn't tell whether a new one on box is the same. Sign in to it again there or take it out, then try again.";
    assert_eq!(m.failed(), why);
    m.untouched(&was);
    assert!(
        !m.text("claude.log").contains("auth login"),
        "nobody signed in for nothing"
    );

    // One that is signed out is nobody's, and is no reason to stop.
    let m = mac();
    fs::remove_file(m.at("spare/who")).unwrap();
    m.begin();
    m.link();
    m.signins.code("good#st4te").unwrap();
    assert_eq!(
        m.end(),
        Signin::SavedThere {
            host: "box".into(),
            logins: 3
        }
    );
}

#[test]
fn a_login_yoke_added_can_be_taken_away_unless_an_agent_is_on_it() {
    let m = mac();
    let before: Value = serde_json::from_str(&m.text(".kitchen/kitchen.json")).unwrap();
    let from = crate::limit_move::now_secs() as u64 * 1000 - 1000;
    m.begin();
    m.link();
    m.signins.code("good#st4te").unwrap();
    m.end();
    let listed = list(&m.b, &m.stop).unwrap().remove(0);
    assert_eq!(listed.logins, 3);
    assert_eq!(listed.added.len(), 1, "not the login that Mac had before");
    let Added { id, at } = listed.added[0].clone();
    assert!(at >= from && at < from + 120_000, "{at}");
    let dir = m.folders()[0].clone();
    let refused = |id: &str| match remove(&m.b, &m.stop, "box", id) {
        Err(BridgeError::Invalid(why)) => why,
        r => panic!("{r:?}"),
    };
    assert_eq!(
        refused("spare"),
        "box has no such login from Yoke any more."
    );
    assert_eq!(
        refused("../../x"),
        "box has no such login from Yoke any more."
    );

    // An agent running on it, in any Kitchen there.
    let mut running = runs_on(&m, "claude --model x", &dir);
    let why = refused(&id);
    running.kill().unwrap();
    running.wait().unwrap();
    assert_eq!(
        why,
        "An agent on box is using that login. Remove or move the agent first."
    );
    assert!(dir.exists());

    remove(&m.b, &m.stop, "box", &id).unwrap();
    let after: Value = serde_json::from_str(&m.text(".kitchen/kitchen.json")).unwrap();
    assert_eq!(after, before);
    assert_eq!(m.folders(), Vec::<PathBuf>::new());
    let service = crate::spend::claude_service(dir.to_str().unwrap());
    assert_eq!(
        m.text("security.log"),
        format!("delete-generic-password -s {service}\n")
    );
    assert!(m.at("spare/who").exists());
}

/// A process on that Mac whose command line begins `command`, with the login in `dir`.
fn runs_on(m: &Mac, command: &str, dir: &Path) -> std::process::Child {
    use std::os::unix::process::CommandExt;
    let program = m.at("agent");
    if !program.exists() {
        fs::copy(std::env::current_exe().unwrap(), &program).unwrap();
    }
    let child = std::process::Command::new(&program)
        .arg0(command)
        .args([
            "--exact",
            "remote_signin::tests::stands_in_for_an_agent",
            "--ignored",
        ])
        .env("CLAUDE_CONFIG_DIR", dir)
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    std::thread::sleep(Duration::from_millis(500));
    child
}

#[test]
fn a_sign_in_left_running_doesnt_keep_its_folder_and_an_agent_does() {
    for (command, stays) in [
        ("/opt/bin/claude auth login --claudeai", false),
        ("/opt/bin/claude --model x", true),
    ] {
        let m = mac();
        let dir = m
            .at("Library/Application Support/is.yoke.app/remote-logins/01j00000000000000000000001");
        let marker = dir.join("yoke-signin");
        fs::create_dir_all(&marker).unwrap();
        assert!(std::process::Command::new("touch")
            .args(["-t", "202601010000"])
            .arg(&marker)
            .status()
            .unwrap()
            .success());
        let mut running = runs_on(&m, command, &dir);
        // It goes even when the sign-in then stops at a login that can't say whose it is.
        m.put("spare/noemail", "");
        m.begin();
        m.failed();
        running.kill().unwrap();
        running.wait().unwrap();
        assert_eq!(dir.exists(), stays, "{command}");
    }
}

/// Run by `runs_on` in a process of its own, with an agent's environment.
#[test]
#[ignore]
fn stands_in_for_an_agent() {
    std::thread::sleep(Duration::from_secs(60));
}

#[test]
fn a_change_to_kitchen_json_meanwhile_is_kept() {
    let m = mac();
    let run = Run::new(Signin::Idle);
    let job = Job {
        b: &m.b,
        stop: &m.stop,
        me: None,
        host: "box",
        run: &run,
    };
    // Another program adds a login between Yoke's read of the file and its write, once.
    let cat = "#!/bin/sh\n/bin/cat \"$@\"\ncase $1 in */kitchen.json) h=$(dirname \"$0\")\n[ -e \"$h/raced\" ] || { : > \"$h/raced\"; printf '{\"accounts\":{\"theirs\":{\"launcher\":[\"y\"]}}}' > \"$1\"; } ;; esac\n";
    m.put("cat", cat);
    fs::set_permissions(m.at("cat"), fs::Permissions::from_mode(0o755)).unwrap();
    job.register("01new", "/logins/01new").unwrap();
    assert!(m.at("raced").exists(), "the other change was made");
    let v: Value = serde_json::from_str(&m.text(".kitchen/kitchen.json")).unwrap();
    assert_eq!(v["accounts"]["theirs"]["launcher"], json!(["y"]));
    assert_eq!(v["accounts"]["01new"]["config_dir"], "/logins/01new");
}

#[test]
fn only_claudes_own_page_is_a_link_and_only_once_whole() {
    let link = |s: &str| signin_link(s);
    let good = "https://claude.com/cai/oauth/authorize?code=true&state=x";
    assert_eq!(link(&format!("visit: {good}\n")).as_deref(), Some(good));
    assert_eq!(
        link(&format!("visit: {good}")),
        None,
        "it may still be arriving"
    );
    for bad in [
        "https://claude.com.evil.example/cai/oauth/authorize?code=true",
        "https://evil.example/?x=https://claude.com/cai/oauth/authorize",
        "https://claude.com/share/abc?x=1",
        "http://claude.com/cai/oauth/authorize?code=true",
        "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A5%2Fcallback",
    ] {
        assert_eq!(link(&format!("{bad}\n")), None, "{bad}");
    }
}

#[test]
fn the_list_says_how_many_logins_each_mac_has_and_why_none_can_be_added() {
    let m = mac();
    assert_eq!(
        list(&m.b, &m.stop).unwrap(),
        [MacLogins {
            host: "box".into(),
            logins: 2,
            added: vec![],
            problem: None
        }]
    );
    fs::remove_file(m.at("kitchen-accounts")).unwrap();
    let old =
        "The Kitchen on box is too old to start agents on a second login. Update it there first.";
    assert_eq!(
        list(&m.b, &m.stop).unwrap(),
        [MacLogins {
            host: "box".into(),
            logins: 2,
            added: vec![],
            problem: Some(old.into())
        }]
    );
    let asked = m.text("claude.log");
    m.stop.stop("test");
    let stopped = "Everything is stopped, so Yoke isn't asking this Mac.";
    assert_eq!(
        list(&m.b, &m.stop).unwrap(),
        [MacLogins {
            host: "box".into(),
            logins: 0,
            added: vec![],
            problem: Some(stopped.into())
        }]
    );
    assert_eq!(m.text("claude.log"), asked);
}

#[test]
fn a_sign_in_that_outlives_its_terminal_is_ended_and_a_reused_pid_is_not() {
    for (ours, ends) in [(true, true), (false, false)] {
        let m = mac();
        let run = Run::new(Signin::Idle);
        let job = Job {
            b: &m.b,
            stop: &m.stop,
            me: None,
            host: "box",
            run: &run,
        };
        let dir = m
            .at("Library/Application Support/is.yoke.app/remote-logins/01j00000000000000000000001");
        fs::create_dir_all(dir.join("yoke-signin")).unwrap();
        let mut left = std::process::Command::new("sleep")
            .arg("60")
            .spawn()
            .unwrap();
        let pid = left.id().to_string();
        let began = std::process::Command::new("ps")
            .args(["-o", "lstart=", "-p", &pid])
            .env("LC_ALL", "C")
            .output()
            .unwrap();
        let began = String::from_utf8(began.stdout).unwrap();
        let began = if ours {
            began.as_str()
        } else {
            "Thu Jan  1 00:00:00 2026"
        };
        fs::write(dir.join("yoke-signin/pid"), format!("{pid}\n{began}")).unwrap();
        // Reaped as it ends, as launchd or sshd would there.
        // one-shot: undoes one sign-in
        let ended = std::thread::scope(|s| {
            let undo = s.spawn(|| job.undo("01j00000000000000000000001", ""));
            while !undo.is_finished() {
                let _ = left.try_wait();
                std::thread::sleep(Duration::from_millis(20));
            }
            undo.join().unwrap().unwrap();
            left.try_wait().unwrap().is_some()
        });
        let _ = left.kill();
        let _ = left.wait();
        assert_eq!(ended, ends);
        assert_eq!(m.folders(), Vec::<PathBuf>::new());
    }
}
