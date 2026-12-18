use super::*;
use std::sync::{Arc, Mutex};

/// Every call any stand-in saw, in order, and which one should fail.
#[derive(Default)]
struct World {
    calls: Vec<String>,
    fail: Option<&'static str>,
    /// What `welcome` answers, one per ask; the last one repeats. Empty means no answer.
    welcomes: Vec<Option<Welcome>>,
    handoff_err: Option<String>,
    keys: BTreeMap<String, [u8; 32]>,
    settings: Option<String>,
    handoff: Option<String>,
    plist: Option<String>,
}

type W = Arc<Mutex<World>>;

fn call(w: &W, name: &'static str) -> Result<(), String> {
    let mut w = w.lock().unwrap();
    w.calls.push(name.into());
    if w.fail == Some(name) {
        return Err(format!("{name} refused"));
    }
    Ok(())
}

struct R(W);
impl Relay for R {
    fn create_room(&self) -> Result<String, String> {
        call(&self.0, "create_room").map(|()| "room-1".into())
    }
    fn make_token(&self, _: &str) -> Result<String, String> {
        call(&self.0, "make_token").map(|()| "token-1".into())
    }
    fn revoke_token(&self, _: &str) -> Result<(), String> {
        call(&self.0, "revoke_token")
    }
}

struct M(W);
impl Remote for M {
    fn install(&self, _: &str, binary: &[u8], sha: &str) -> Result<(), String> {
        assert_eq!(sha, sha256_hex(binary));
        call(&self.0, "install")
    }
    fn remove_binary(&self, _: &str) -> Result<(), String> {
        call(&self.0, "remove_binary")
    }
    fn write_settings(&self, _: &str, json: &str) -> Result<(), String> {
        call(&self.0, "write_settings")?;
        self.0.lock().unwrap().settings = Some(json.into());
        Ok(())
    }
    fn remove_settings(&self, _: &str) -> Result<(), String> {
        call(&self.0, "remove_settings")
    }
    fn write_handoff(&self, _: &str, body: &str) -> Result<(), String> {
        call(&self.0, "write_handoff")?;
        self.0.lock().unwrap().handoff = Some(body.into());
        Ok(())
    }
    fn remove_handoff(&self, _: &str) -> Result<(), String> {
        call(&self.0, "remove_handoff")
    }
    fn load_agent(&self, _: &str, plist: &str) -> Result<(), String> {
        call(&self.0, "load_agent")?;
        self.0.lock().unwrap().plist = Some(plist.into());
        Ok(())
    }
    fn unload_agent(&self, _: &str) -> Result<(), String> {
        call(&self.0, "unload_agent")
    }
    fn restart_agent(&self, _: &str) -> Result<(), String> {
        call(&self.0, "restart_agent")
    }
    fn handoff_err(&self, _: &str) -> Result<Option<String>, String> {
        call(&self.0, "handoff_err")?;
        Ok(self.0.lock().unwrap().handoff_err.clone())
    }
    fn remove_all(&self, _: &str) -> Result<(), String> {
        call(&self.0, "remove_all")
    }
}

struct Y(W);
impl Yoked for Y {
    fn binary(&self) -> Result<Vec<u8>, String> {
        Ok(b"yoked binary".to_vec())
    }
    fn version(&self) -> String {
        "1.2.0".into()
    }
    fn protocol(&self) -> u32 {
        1
    }
    fn program(&self) -> Vec<String> {
        vec!["~/.yoke/yoked/bin/yoked".into()]
    }
    fn settings(&self, room: &str) -> String {
        format!("{{\"room\":\"{room}\"}}")
    }
    fn handoff(&self, _: &[u8; 32], token: &str) -> String {
        format!("{{\"token\":\"{token}\"}}")
    }
    fn welcome(&self, _: &str, _: &[u8; 32], _: &str) -> Result<Option<Welcome>, String> {
        let mut w = self.0.lock().unwrap();
        w.calls.push("welcome".into());
        let next = if w.welcomes.len() > 1 {
            w.welcomes.remove(0)
        } else {
            w.welcomes.first().cloned().flatten()
        };
        Ok(next)
    }
}

struct K(W);
impl Keys for K {
    fn set(&self, host: &str, key: &[u8; 32]) -> Result<(), String> {
        call(&self.0, "key_set")?;
        self.0.lock().unwrap().keys.insert(host.into(), *key);
        Ok(())
    }
    fn get(&self, host: &str) -> Result<Option<[u8; 32]>, String> {
        Ok(self.0.lock().unwrap().keys.get(host).copied())
    }
    fn delete(&self, host: &str) -> Result<(), String> {
        call(&self.0, "key_delete")?;
        self.0.lock().unwrap().keys.remove(host);
        Ok(())
    }
}

fn welcome(version: &str, protocol: u32) -> Option<Welcome> {
    Some(Welcome {
        version: version.into(),
        protocol,
    })
}

fn ends(w: &W) -> Ends {
    Ends {
        relay: Box::new(R(w.clone())),
        remote: Box::new(M(w.clone())),
        yoked: Box::new(Y(w.clone())),
        keys: Box::new(K(w.clone())),
        deadline: Duration::from_millis(300),
        err_after: Duration::from_millis(20),
        poll_every: Duration::from_millis(5),
    }
}

fn world(welcomes: Vec<Option<Welcome>>) -> W {
    Arc::new(Mutex::new(World {
        welcomes,
        ..Default::default()
    }))
}

fn calls(w: &W) -> Vec<String> {
    let mut c = w.lock().unwrap().calls.clone();
    c.dedup();
    c
}

const NEVER: &dyn Fn() -> bool = &|| false;

#[test]
fn pairing_runs_each_step_in_order_and_ends_paired() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", 1)]);
    let m = pair(&ends(&w), dir.path(), "imac", NEVER);
    assert_eq!(
        m.state,
        State::Paired {
            version: "1.2.0".into()
        }
    );
    assert_eq!(
        calls(&w),
        [
            "create_room",
            "key_set",
            "make_token",
            "install",
            "write_settings",
            "write_handoff",
            "load_agent",
            "welcome"
        ]
    );
    let w = w.lock().unwrap();
    assert!(w.handoff.as_deref().unwrap().contains("token-1"));
    assert!(w.keys.contains_key("imac"));
    let plist = w.plist.as_deref().unwrap();
    assert!(plist.contains("<string>@HOME@/.yoke/yoked/bin/yoked</string>"));
    assert!(plist.contains("<key>SuccessfulExit</key>\n    <false/>"));
    // The row and the log are plain files in the app folder, the token in neither.
    let row = Machines::new(dir.path()).get("imac");
    assert_eq!(row.room.as_deref(), Some("room-1"));
    let log = std::fs::read_to_string(dir.path().join(LOG_FILE)).unwrap();
    assert!(log.contains("\"action\":\"pair\"") && log.contains("\"undo\":\"unpair\""));
    let state = std::fs::read_to_string(dir.path().join(STATE_FILE)).unwrap();
    assert!(!state.contains("token-1") && !log.contains("token-1"));
}

#[test]
fn each_failed_step_is_named_and_what_came_before_is_undone_in_reverse() {
    // A step on the other Mac may stop partway, so it is undone too.
    let cases: [(&str, Step, &[&str]); 7] = [
        ("create_room", Step::Room, &[]),
        ("key_set", Step::Key, &[]),
        ("make_token", Step::Token, &["key_delete"]),
        (
            "install",
            Step::Copy,
            &["remove_binary", "revoke_token", "key_delete"],
        ),
        (
            "write_settings",
            Step::Settings,
            &[
                "remove_settings",
                "remove_binary",
                "revoke_token",
                "key_delete",
            ],
        ),
        (
            "write_handoff",
            Step::Handoff,
            &[
                "remove_handoff",
                "remove_settings",
                "remove_binary",
                "revoke_token",
                "key_delete",
            ],
        ),
        (
            "load_agent",
            Step::Agent,
            &[
                "unload_agent",
                "remove_handoff",
                "remove_settings",
                "remove_binary",
                "revoke_token",
                "key_delete",
            ],
        ),
    ];
    for (op, failed, undone) in cases {
        let dir = tempfile::tempdir().unwrap();
        let w = world(vec![welcome("1.2.0", 1)]);
        w.lock().unwrap().fail = Some(op);
        let m = pair(&ends(&w), dir.path(), "imac", NEVER);
        assert_eq!(
            m.state,
            State::Failed {
                step: failed,
                reason: format!("{op} refused")
            },
            "{op}"
        );
        let all = calls(&w);
        let after = &all[all.iter().position(|c| c == op).unwrap() + 1..];
        assert_eq!(after, undone, "{op}");
        assert!(m.done.is_empty(), "{op}");
        assert!(w.lock().unwrap().keys.is_empty(), "{op}");
        let log = std::fs::read_to_string(dir.path().join(LOG_FILE)).unwrap();
        assert!(log.contains(&format!("failed: {}", failed.label())), "{op}");
    }
}

#[test]
fn with_no_welcome_the_row_names_handoff_err_and_after_the_deadline_all_is_undone() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![None]);
    w.lock().unwrap().handoff_err = Some("Log in on imac to finish pairing".into());
    let e = ends(&w);
    let seen = Arc::new(Mutex::new(None));
    // one-shot: a thread that watches the row while the test pairs
    std::thread::scope(|s| {
        let path = dir.path().to_path_buf();
        let seen = seen.clone();
        s.spawn(move || {
            // While it waits, the row says why.
            for _ in 0..200 {
                let row = Machines::new(&path).get("imac");
                if let State::Pairing {
                    reason: Some(r), ..
                } = row.state
                {
                    *seen.lock().unwrap() = Some(r);
                    return;
                }
                std::thread::sleep(Duration::from_millis(2));
            }
        });
        let m = pair(&e, dir.path(), "imac", NEVER);
        assert_eq!(
            m.state,
            State::Failed {
                step: Step::Welcome,
                reason: "Log in on imac to finish pairing".into()
            }
        );
    });
    assert_eq!(
        seen.lock().unwrap().as_deref(),
        Some("Log in on imac to finish pairing")
    );
    let all = calls(&w);
    assert_eq!(
        all[all.len() - 6..],
        [
            "unload_agent",
            "remove_handoff",
            "remove_settings",
            "remove_binary",
            "revoke_token",
            "key_delete"
        ]
    );
}

#[test]
fn a_pairing_with_no_welcome_at_all_is_undone_after_the_deadline() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![None]);
    let started = Instant::now();
    let m = pair(&ends(&w), dir.path(), "imac", NEVER);
    assert!(started.elapsed() >= Duration::from_millis(300));
    assert_eq!(
        m.state,
        State::Failed {
            step: Step::Welcome,
            reason: "No answer in 10 minutes".into()
        }
    );
    assert!(calls(&w).contains(&"revoke_token".to_string()));
    // The row offers to pair again: a second pairing starts over.
    w.lock().unwrap().welcomes = vec![welcome("1.2.0", 1)];
    let again = pair(&ends(&w), dir.path(), "imac", NEVER);
    assert!(matches!(again.state, State::Paired { .. }));
}

#[test]
fn stop_ends_the_wait_and_undoes_the_pairing() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![None]);
    let m = pair(&ends(&w), dir.path(), "imac", &|| true);
    assert!(matches!(
        m.state,
        State::Failed {
            step: Step::Welcome,
            ..
        }
    ));
    assert!(w.lock().unwrap().keys.is_empty());
}

#[test]
fn an_older_welcome_reinstalls_and_a_new_welcome_follows() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.1.0", 1), welcome("1.2.0", 1)]);
    let m = pair(&ends(&w), dir.path(), "imac", NEVER);
    assert_eq!(
        m.state,
        State::Paired {
            version: "1.2.0".into()
        }
    );
    let all = calls(&w);
    let tail = &all[all.iter().position(|c| c == "load_agent").unwrap()..];
    assert_eq!(
        tail,
        [
            "load_agent",
            "welcome",
            "install",
            "restart_agent",
            "welcome"
        ]
    );
}

#[test]
fn a_paired_mac_with_another_protocol_major_needs_update_and_update_fixes_it() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", 1)]);
    let e = ends(&w);
    pair(&e, dir.path(), "imac", NEVER);
    let m = on_welcome(&e, dir.path(), "imac", &welcome("2.0.0", 2).unwrap(), NEVER);
    assert_eq!(
        m.state,
        State::NeedsUpdate {
            version: "2.0.0".into()
        }
    );
    w.lock().unwrap().calls.clear();
    let m = update(&e, dir.path(), "imac", NEVER);
    assert_eq!(
        m.state,
        State::Paired {
            version: "1.2.0".into()
        }
    );
    assert_eq!(calls(&w), ["install", "restart_agent", "welcome"]);
}

#[test]
fn a_paired_mac_with_an_older_server_is_updated_on_its_welcome() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", 1)]);
    let e = ends(&w);
    pair(&e, dir.path(), "imac", NEVER);
    w.lock().unwrap().calls.clear();
    let m = on_welcome(&e, dir.path(), "imac", &welcome("1.0.9", 1).unwrap(), NEVER);
    assert!(matches!(m.state, State::Paired { .. }));
    assert_eq!(calls(&w), ["install", "restart_agent", "welcome"]);
}

#[test]
fn unpair_revokes_the_token_first_then_removes_the_agent_and_logs_its_undo() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", 1)]);
    let e = ends(&w);
    pair(&e, dir.path(), "imac", NEVER);
    w.lock().unwrap().calls.clear();
    let m = unpair(&e, dir.path(), "imac").unwrap();
    assert_eq!(m.state, State::Unpaired);
    assert_eq!(calls(&w), ["revoke_token", "key_delete", "remove_all"]);
    assert!(Machines::new(dir.path()).all().is_empty());
    let log = std::fs::read_to_string(dir.path().join(LOG_FILE)).unwrap();
    let last: serde_json::Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
    assert_eq!(last["action"], "unpair");
    assert_eq!(last["undo"], "pair");
    assert_eq!(last["room"], "room-1");
}

#[test]
fn unpair_without_ssh_still_cuts_the_mac_off_and_keeps_the_row_until_it_reaches_it() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", 1)]);
    let e = ends(&w);
    pair(&e, dir.path(), "imac", NEVER);
    w.lock().unwrap().fail = Some("remove_all");
    let m = unpair(&e, dir.path(), "imac").unwrap();
    assert_eq!(
        m.state,
        State::Leftover {
            reason: "its server stays until imac is reachable: remove_all refused".into()
        }
    );
    assert!(calls(&w).contains(&"revoke_token".to_string()));
    let log = std::fs::read_to_string(dir.path().join(LOG_FILE)).unwrap();
    assert!(log.contains("its server stays until imac is reachable"));
    // The row stays until Unpair reaches the Mac.
    w.lock().unwrap().fail = None;
    assert_eq!(
        unpair(&e, dir.path(), "imac").unwrap().state,
        State::Unpaired
    );
    assert!(Machines::new(dir.path()).all().is_empty());
}

#[test]
fn unpair_keeps_the_mac_paired_when_the_relay_wont_revoke() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", 1)]);
    let e = ends(&w);
    pair(&e, dir.path(), "imac", NEVER);
    w.lock().unwrap().fail = Some("revoke_token");
    w.lock().unwrap().calls.clear();
    assert!(unpair(&e, dir.path(), "imac").is_err());
    assert_eq!(calls(&w), ["revoke_token"]);
    assert!(matches!(
        Machines::new(dir.path()).get("imac").state,
        State::Paired { .. }
    ));
}

#[test]
fn a_pairing_interrupted_by_quitting_is_undone_at_the_next_start() {
    let dir = tempfile::tempdir().unwrap();
    let rows = Machines::new(dir.path());
    let mut m = Machine::unpaired("imac");
    m.room = Some("room-1".into());
    m.done = vec![Step::Room, Step::Key, Step::Token, Step::Copy];
    m.state = State::Pairing {
        step: Step::Settings,
        reason: None,
    };
    rows.put(&m).unwrap();
    let w = world(vec![]);
    settle_interrupted(&ends(&w), dir.path());
    assert_eq!(calls(&w), ["remove_binary", "revoke_token", "key_delete"]);
    assert_eq!(
        rows.get("imac").state,
        State::Failed {
            step: Step::Settings,
            reason: "Yoke quit while pairing".into()
        }
    );
}

#[test]
fn versions_compare_by_number() {
    assert!(older("0.1.9", "0.1.10"));
    assert!(!older("0.1.10", "0.1.9"));
    assert!(!older("1.2.0", "1.2.0"));
    assert!(older("v1.2", "1.2.1"));
}

#[test]
fn unpair_refuses_a_mac_that_isnt_paired() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![]);
    assert_eq!(
        unpair(&ends(&w), dir.path(), "typo").unwrap_err(),
        "typo isn't paired"
    );
    assert!(calls(&w).is_empty());
}

#[test]
fn an_update_that_doesnt_go_keeps_the_row_and_says_why_and_waits_an_hour_to_try_again() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", 1)]);
    let e = ends(&w);
    pair(&e, dir.path(), "imac", NEVER);
    w.lock().unwrap().fail = Some("restart_agent");
    w.lock().unwrap().calls.clear();
    let m = on_welcome(&e, dir.path(), "imac", &welcome("1.0.9", 1).unwrap(), NEVER);
    assert_eq!(
        m.state,
        State::Paired {
            version: "1.0.9".into()
        }
    );
    assert_eq!(m.problem.as_deref(), Some("restart_agent refused"));
    assert_eq!(calls(&w), ["install", "restart_agent"]);
    w.lock().unwrap().calls.clear();
    on_welcome(&e, dir.path(), "imac", &welcome("1.0.9", 1).unwrap(), NEVER);
    assert!(calls(&w).is_empty(), "no second update within the hour");
    // Stop holds an update back too.
    let mut row = Machines::new(dir.path()).get("imac");
    row.tried = 0;
    Machines::new(dir.path()).put(&row).unwrap();
    on_welcome(
        &e,
        dir.path(),
        "imac",
        &welcome("1.0.9", 1).unwrap(),
        &|| true,
    );
    assert!(calls(&w).is_empty());
}

#[test]
fn a_mac_is_taken_by_one_thread_at_a_time_and_settling_skips_it() {
    let dir = tempfile::tempdir().unwrap();
    let rows = Machines::new(dir.path());
    let mut m = Machine::unpaired("busy-mac");
    m.done = vec![Step::Room, Step::Key];
    m.state = State::Pairing {
        step: Step::Token,
        reason: None,
    };
    rows.put(&m).unwrap();
    let held = Busy::take("busy-mac").unwrap();
    assert!(Busy::take("busy-mac").is_none());
    let w = world(vec![]);
    settle_interrupted(&ends(&w), dir.path());
    assert!(calls(&w).is_empty());
    assert_eq!(rows.get("busy-mac"), m);
    drop(held);
    settle_interrupted(&ends(&w), dir.path());
    assert_eq!(calls(&w), ["key_delete"]);
}

#[test]
fn a_failed_pairing_with_steps_not_undone_is_undone_before_it_pairs_again() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![None]);
    w.lock().unwrap().fail = Some("revoke_token");
    let m = pair(&ends(&w), dir.path(), "imac", &|| true);
    assert_eq!(m.done, [Step::Token]);
    let State::Failed { reason, .. } = &m.state else {
        panic!("{m:?}")
    };
    assert!(reason.contains("Not undone yet"), "{reason}");
    w.lock().unwrap().fail = None;
    w.lock().unwrap().welcomes = vec![welcome("1.2.0", 1)];
    w.lock().unwrap().calls.clear();
    let m = pair(&ends(&w), dir.path(), "imac", NEVER);
    assert!(matches!(m.state, State::Paired { .. }));
    assert_eq!(calls(&w)[..2], ["revoke_token", "create_room"]);
}
