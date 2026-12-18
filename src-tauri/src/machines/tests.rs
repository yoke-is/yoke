use super::*;
use std::sync::{Arc, Mutex};

/// Every call any stand-in saw, in order, and which one should fail.
#[derive(Default)]
struct World {
    calls: Vec<String>,
    fail: Option<&'static str>,
    /// What `welcome` answers, one per ask; the last one repeats. Empty means no answer.
    welcomes: Vec<Option<Welcome>>,
    why_waiting: Option<String>,
    settings: Option<String>,
    /// This Mac's node key is gone from the Keychain.
    no_key: bool,
    /// The node refuses what this Mac sends.
    refuse: bool,
    /// The node answers in a form this app can't read.
    garbled: bool,
    /// The node's binary can't run.
    cant_run: bool,
    plist: Option<String>,
}

type W = Arc<Mutex<World>>;

/// Node keys: this Mac's, the other Mac's, and a third node's, as 32 bytes in base64url.
const OWN: &str = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE";
const IMAC: &str = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI";
const OTHER: &str = "AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM";

fn call(w: &W, name: &'static str) -> Result<(), String> {
    let mut w = w.lock().unwrap();
    w.calls.push(name.into());
    if w.fail == Some(name) {
        return Err(format!("{name} refused"));
    }
    Ok(())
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
    fn why_waiting(&self, _: &str, file: &str) -> Result<Option<String>, String> {
        assert_eq!(file, "start.err");
        call(&self.0, "why_waiting")?;
        Ok(self.0.lock().unwrap().why_waiting.clone())
    }
    fn remove_all(&self, _: &str) -> Result<(), String> {
        call(&self.0, "remove_all")
    }
    fn call(&self, _: &str, input: &str) -> Result<Call, String> {
        assert_eq!(input, "hello");
        let mut w = self.0.lock().unwrap();
        w.calls.push("welcome".into());
        if w.refuse {
            return Ok(Call::Refused);
        }
        if w.cant_run {
            return Ok(Call::CantRun);
        }
        if w.garbled {
            return Ok(Call::Answered("something else".into()));
        }
        let next = if w.welcomes.len() > 1 {
            w.welcomes.remove(0)
        } else {
            w.welcomes.first().cloned().flatten()
        };
        Ok(match next {
            Some(n) => Call::Answered(format!(
                "{} {} {} {}",
                n.version, n.compatible, n.key, n.owner
            )),
            None => Call::NotRunning,
        })
    }
}

struct Y;
impl Yoked for Y {
    fn binary(&self) -> Result<Vec<u8>, String> {
        Ok(b"yoked binary".to_vec())
    }
    fn version(&self) -> String {
        "1.2.0".into()
    }
    fn settings(&self, owner: &str) -> String {
        format!("{{\"owner\":\"{owner}\"}}")
    }
    fn waiting_file(&self) -> &'static str {
        "start.err"
    }
    fn hello(&self) -> Result<String, String> {
        Ok("hello".into())
    }
    fn read_welcome(&self, answer: &str) -> Result<Welcome, String> {
        let p: Vec<&str> = answer.split(' ').collect();
        if p.len() != 4 {
            return Err("no welcome".into());
        }
        Ok(Welcome {
            version: p[0].into(),
            compatible: p[1] == "true",
            key: p[2].into(),
            owner: p[3].into(),
        })
    }
}

struct K(W);
impl Keys for K {
    fn own(&self) -> Result<String, String> {
        call(&self.0, "own_key").map(|()| OWN.into())
    }
    fn existing(&self) -> Result<Option<String>, String> {
        call(&self.0, "own_key")?;
        Ok((!self.0.lock().unwrap().no_key).then(|| OWN.into()))
    }
}

/// A `welcome` from the other Mac's node, running for this Mac.
fn welcome(version: &str, compatible: bool) -> Option<Welcome> {
    keyed(version, compatible, IMAC)
}

fn keyed(version: &str, compatible: bool, key: &str) -> Option<Welcome> {
    owned(version, compatible, key, OWN)
}

fn owned(version: &str, compatible: bool, key: &str, owner: &str) -> Option<Welcome> {
    Some(Welcome {
        version: version.into(),
        compatible,
        key: key.into(),
        owner: owner.into(),
    })
}

fn ends(w: &W) -> Ends {
    Ends {
        remote: Box::new(M(w.clone())),
        yoked: Box::new(Y),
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
fn pairing_runs_each_step_in_order_and_pins_the_nodes_key() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    let m = pair(&ends(&w), dir.path(), "imac", NEVER);
    assert_eq!(
        m.state,
        State::Paired {
            version: "1.2.0".into()
        }
    );
    assert_eq!(m.key.as_deref(), Some(IMAC));
    assert_eq!(
        calls(&w),
        [
            "own_key",
            "install",
            "write_settings",
            "load_agent",
            "welcome"
        ]
    );
    let w = w.lock().unwrap();
    // The node is told whose it is: this Mac's public key, never a secret.
    assert_eq!(
        w.settings.as_deref(),
        Some(format!("{{\"owner\":\"{OWN}\"}}").as_str())
    );
    let plist = w.plist.as_deref().unwrap();
    assert!(
        plist.contains(
            "\t\t<string>@HOME@/.yoke/yoked/bin/yoked</string>\n\t\t<string>run</string>\n"
        ),
        "{plist}"
    );
    let row = Machines::new(dir.path()).get("imac");
    assert_eq!(row.key.as_deref(), Some(IMAC));
    let log = std::fs::read_to_string(dir.path().join(LOG_FILE)).unwrap();
    assert!(log.contains("\"action\":\"pair\"") && log.contains("\"undo\":\"unpair\""));
}

#[test]
fn each_failed_step_is_named_and_what_came_before_is_undone_in_reverse() {
    // A step on the other Mac may stop partway, so it is undone too.
    let cases: [(&str, Step, &[&str]); 4] = [
        ("own_key", Step::Key, &[]),
        ("install", Step::Copy, &["remove_binary"]),
        (
            "write_settings",
            Step::Settings,
            &["remove_settings", "remove_binary"],
        ),
        (
            "load_agent",
            Step::Agent,
            &["unload_agent", "remove_settings", "remove_binary"],
        ),
    ];
    for (op, failed, undone) in cases {
        let dir = tempfile::tempdir().unwrap();
        let w = world(vec![welcome("1.2.0", true)]);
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
        assert!(m.done.is_empty() && m.key.is_none(), "{op}");
        let log = std::fs::read_to_string(dir.path().join(LOG_FILE)).unwrap();
        assert!(log.contains(&format!("failed: {}", failed.label())), "{op}");
    }
}

#[test]
fn with_no_welcome_the_row_says_why_the_node_waits_and_after_the_deadline_all_is_undone() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![None]);
    w.lock().unwrap().why_waiting = Some("Log in on imac to finish pairing".into());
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
        all[all.len() - 3..],
        ["unload_agent", "remove_settings", "remove_binary"]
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
    assert!(calls(&w).contains(&"remove_binary".to_string()));
    // The row offers to pair again: a second pairing starts over.
    w.lock().unwrap().welcomes = vec![welcome("1.2.0", true)];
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
    assert!(m.done.is_empty());
}

#[test]
fn an_older_welcome_reinstalls_and_a_new_welcome_from_the_same_key_follows() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.1.0", true), welcome("1.2.0", true)]);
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
fn a_new_welcome_from_another_key_during_pairing_fails_it() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.1.0", true), keyed("1.2.0", true, OTHER)]);
    let m = pair(&ends(&w), dir.path(), "imac", NEVER);
    assert_eq!(
        m.state,
        State::Failed {
            step: Step::Welcome,
            reason: "The node answered with another key".into()
        }
    );
    assert!(m.key.is_none());
}

#[test]
fn a_paired_mac_answering_with_another_key_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    let e = ends(&w);
    pair(&e, dir.path(), "imac", NEVER);
    w.lock().unwrap().calls.clear();
    let m = on_welcome(
        &e,
        dir.path(),
        "imac",
        &keyed("1.2.0", true, OTHER).unwrap(),
        NEVER,
    );
    assert_eq!(m.state, State::KeyChanged);
    assert_eq!(m.key.as_deref(), Some(IMAC), "the pin stays");
    assert!(calls(&w).is_empty(), "nothing sent to the Mac");
    // Only unpairing and pairing again pins a new key.
    unpair(&e, dir.path(), "imac").unwrap();
    w.lock().unwrap().welcomes = vec![keyed("1.2.0", true, OTHER)];
    let m = pair(&e, dir.path(), "imac", NEVER);
    assert_eq!(m.key.as_deref(), Some(OTHER));
}

#[test]
fn a_paired_mac_in_another_protocol_needs_update_and_update_fixes_it() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    let e = ends(&w);
    pair(&e, dir.path(), "imac", NEVER);
    let m = on_welcome(
        &e,
        dir.path(),
        "imac",
        &welcome("2.0.0", false).unwrap(),
        NEVER,
    );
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
    assert_eq!(
        calls(&w),
        ["own_key", "install", "restart_agent", "welcome"]
    );
}

#[test]
fn a_paired_mac_with_an_older_node_is_updated_on_its_welcome() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    let e = ends(&w);
    pair(&e, dir.path(), "imac", NEVER);
    w.lock().unwrap().calls.clear();
    let m = on_welcome(
        &e,
        dir.path(),
        "imac",
        &welcome("1.0.9", true).unwrap(),
        NEVER,
    );
    assert!(matches!(m.state, State::Paired { .. }));
    assert_eq!(
        calls(&w),
        ["own_key", "install", "restart_agent", "welcome"]
    );
}

#[test]
fn an_update_that_doesnt_go_keeps_the_row_and_says_why_and_waits_an_hour_to_try_again() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    let e = ends(&w);
    pair(&e, dir.path(), "imac", NEVER);
    w.lock().unwrap().fail = Some("restart_agent");
    w.lock().unwrap().calls.clear();
    let old = welcome("1.0.9", true).unwrap();
    let m = on_welcome(&e, dir.path(), "imac", &old, NEVER);
    assert_eq!(
        m.state,
        State::Paired {
            version: "1.0.9".into()
        }
    );
    assert_eq!(m.problem.as_deref(), Some("restart_agent refused"));
    assert_eq!(calls(&w), ["own_key", "install", "restart_agent"]);
    w.lock().unwrap().calls.clear();
    on_welcome(&e, dir.path(), "imac", &old, NEVER);
    assert_eq!(calls(&w), ["own_key"], "no second update within the hour");
    // Stop holds an update back too.
    let rows = Machines::new(dir.path());
    let mut row = rows.get("imac");
    row.tried = 0;
    rows.put(&row).unwrap();
    w.lock().unwrap().calls.clear();
    on_welcome(&e, dir.path(), "imac", &old, &|| true);
    assert_eq!(calls(&w), ["own_key"]);
}

#[test]
fn unpair_forgets_the_key_and_removes_the_node_and_logs_its_undo() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    let e = ends(&w);
    pair(&e, dir.path(), "imac", NEVER);
    w.lock().unwrap().calls.clear();
    let m = unpair(&e, dir.path(), "imac").unwrap();
    assert_eq!(m.state, State::Unpaired);
    assert_eq!(calls(&w), ["remove_all"]);
    assert!(Machines::new(dir.path()).all().is_empty());
    let log = std::fs::read_to_string(dir.path().join(LOG_FILE)).unwrap();
    let lines: Vec<serde_json::Value> = log
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    // One line for the unpair, written once the node is gone, naming the key it forgot.
    let unpairs: Vec<_> = lines.iter().filter(|l| l["action"] == "unpair").collect();
    assert_eq!(unpairs.len(), 1);
    assert_eq!(unpairs[0]["key"], IMAC);
    assert_eq!(unpairs[0]["undo"], "pair");
}

#[test]
fn unpair_without_ssh_forgets_the_key_and_keeps_the_row_until_it_reaches_the_mac() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    let e = ends(&w);
    pair(&e, dir.path(), "imac", NEVER);
    w.lock().unwrap().fail = Some("remove_all");
    let m = unpair(&e, dir.path(), "imac").unwrap();
    assert_eq!(
        m.state,
        State::Leftover {
            reason: "its node keeps running until imac is reachable: remove_all refused".into()
        }
    );
    assert!(m.key.is_none());
    // Not undoable by pairing again while the node still runs there: Unpair is what's left.
    let log = std::fs::read_to_string(dir.path().join(LOG_FILE)).unwrap();
    let last: serde_json::Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
    assert_eq!(last["action"], "unpair");
    assert_eq!(last["key"], IMAC);
    assert!(last["undo"].is_null());
    w.lock().unwrap().fail = None;
    assert_eq!(
        unpair(&e, dir.path(), "imac").unwrap().state,
        State::Unpaired
    );
    assert!(Machines::new(dir.path()).all().is_empty());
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
fn a_pairing_interrupted_by_quitting_is_undone_at_the_next_start() {
    let dir = tempfile::tempdir().unwrap();
    let rows = Machines::new(dir.path());
    let mut m = Machine::unpaired("imac");
    m.done = vec![Step::Key, Step::Copy, Step::Settings];
    m.state = State::Pairing {
        step: Step::Settings,
        reason: None,
    };
    rows.put(&m).unwrap();
    let w = world(vec![]);
    settle_interrupted(&ends(&w), dir.path());
    assert_eq!(calls(&w), ["remove_settings", "remove_binary"]);
    assert_eq!(
        rows.get("imac").state,
        State::Failed {
            step: Step::Settings,
            reason: "Yoke quit while pairing".into()
        }
    );
}

#[test]
fn a_mac_is_taken_by_one_thread_at_a_time_and_settling_skips_it() {
    let dir = tempfile::tempdir().unwrap();
    let rows = Machines::new(dir.path());
    let mut m = Machine::unpaired("busy-mac");
    m.done = vec![Step::Key, Step::Copy];
    m.state = State::Pairing {
        step: Step::Copy,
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
    assert_eq!(calls(&w), ["remove_binary"]);
}

#[test]
fn a_failed_pairing_with_steps_not_undone_is_undone_before_it_pairs_again() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![None]);
    w.lock().unwrap().fail = Some("remove_binary");
    let m = pair(&ends(&w), dir.path(), "imac", &|| true);
    assert_eq!(m.done, [Step::Copy]);
    let State::Failed { reason, .. } = &m.state else {
        panic!("{m:?}")
    };
    assert!(reason.contains("Not undone yet"), "{reason}");
    w.lock().unwrap().fail = None;
    w.lock().unwrap().welcomes = vec![welcome("1.2.0", true)];
    w.lock().unwrap().calls.clear();
    let m = pair(&ends(&w), dir.path(), "imac", NEVER);
    assert!(matches!(m.state, State::Paired { .. }));
    assert_eq!(calls(&w)[..2], ["remove_binary", "own_key"]);
}

#[test]
fn this_macs_node_key_is_ed25519_and_its_public_half_is_32_bytes_in_base64url() {
    use base64::Engine;
    let doc = new_key().unwrap();
    let public = public_of(&doc).unwrap();
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(&public)
        .unwrap();
    assert_eq!(raw.len(), 32);
    assert_eq!(public_of(&doc).unwrap(), public, "the same key every time");
    assert_ne!(public_of(&new_key().unwrap()).unwrap(), public);
    assert!(public_of(b"not a key").is_err());
}

#[test]
fn a_node_running_for_another_mac_or_without_a_valid_key_is_never_pinned() {
    for (answer, why) in [
        (
            owned("1.2.0", true, IMAC, OTHER),
            "The node there runs for another Mac",
        ),
        (
            keyed("1.2.0", true, ""),
            "The node answered without a valid key",
        ),
        (
            keyed("1.2.0", true, "c2hvcnQ"),
            "The node answered without a valid key",
        ),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let w = world(vec![answer]);
        let m = pair(&ends(&w), dir.path(), "imac", NEVER);
        assert_eq!(
            m.state,
            State::Failed {
                step: Step::Welcome,
                reason: why.into()
            }
        );
        assert!(m.key.is_none());
        assert!(m.done.is_empty(), "undone: {:?}", calls(&w));
    }
}

#[test]
fn an_update_answered_by_another_key_or_owner_keeps_the_pin_and_says_why() {
    for (answer, why) in [
        (
            keyed("1.2.0", true, OTHER),
            "The node answered with another key",
        ),
        (
            owned("1.2.0", true, IMAC, OTHER),
            "The node there runs for another Mac",
        ),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let w = world(vec![welcome("1.2.0", true)]);
        let e = ends(&w);
        pair(&e, dir.path(), "imac", NEVER);
        w.lock().unwrap().welcomes = vec![answer];
        let m = update(&e, dir.path(), "imac", NEVER);
        assert_eq!(m.problem.as_deref(), Some(why));
        assert_eq!(m.key.as_deref(), Some(IMAC));
        assert!(matches!(m.state, State::Paired { .. }));
    }
}

#[test]
fn a_mac_whose_key_changed_is_neither_paired_nor_updated_until_it_is_unpaired() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    let e = ends(&w);
    pair(&e, dir.path(), "imac", NEVER);
    on_welcome(
        &e,
        dir.path(),
        "imac",
        &keyed("1.2.0", true, OTHER).unwrap(),
        NEVER,
    );
    w.lock().unwrap().calls.clear();
    assert_eq!(pair(&e, dir.path(), "imac", NEVER).state, State::KeyChanged);
    assert_eq!(
        update(&e, dir.path(), "imac", NEVER).state,
        State::KeyChanged
    );
    assert!(calls(&w).is_empty());
    w.lock().unwrap().fail = Some("remove_all");
    let m = unpair(&e, dir.path(), "imac").unwrap();
    assert!(matches!(m.state, State::Leftover { .. }));
    assert!(m.key.is_none());
}

#[test]
fn a_paired_node_answering_for_another_mac_is_refused_and_the_pin_stays() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    let e = ends(&w);
    pair(&e, dir.path(), "imac", NEVER);
    let m = on_welcome(
        &e,
        dir.path(),
        "imac",
        &owned("1.2.0", true, IMAC, OTHER).unwrap(),
        NEVER,
    );
    assert_eq!(m.state, State::KeyChanged);
    assert_eq!(m.key.as_deref(), Some(IMAC));
}

#[test]
fn a_reinstalled_node_answering_for_another_mac_fails_the_pairing() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![
        welcome("1.1.0", true),
        owned("1.2.0", true, IMAC, OTHER),
    ]);
    let m = pair(&ends(&w), dir.path(), "imac", NEVER);
    assert_eq!(
        m.state,
        State::Failed {
            step: Step::Welcome,
            reason: "The node there runs for another Mac".into()
        }
    );
}

#[test]
fn an_update_without_this_macs_node_key_touches_nothing_on_the_mac() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    let e = ends(&w);
    pair(&e, dir.path(), "imac", NEVER);
    w.lock().unwrap().no_key = true;
    w.lock().unwrap().calls.clear();
    let m = update(&e, dir.path(), "imac", NEVER);
    assert_eq!(calls(&w), ["own_key"], "no install, no restart");
    assert_eq!(
        m.problem.as_deref(),
        Some("This Mac's node key is gone from the Keychain. Unpair, then pair again")
    );
}

#[test]
fn unpair_tried_again_after_a_leftover_logs_what_it_did_this_time() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    let e = ends(&w);
    pair(&e, dir.path(), "imac", NEVER);
    w.lock().unwrap().fail = Some("remove_all");
    unpair(&e, dir.path(), "imac").unwrap();
    w.lock().unwrap().fail = None;
    unpair(&e, dir.path(), "imac").unwrap();
    let log = std::fs::read_to_string(dir.path().join(LOG_FILE)).unwrap();
    let last: serde_json::Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
    assert_eq!(last["outcome"], "removed its node");
    assert!(last["key"].is_null());
    assert_eq!(last["undo"], "pair");
}

#[test]
fn a_welcome_this_mac_cant_check_keeps_the_row_and_says_why() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    let e = ends(&w);
    pair(&e, dir.path(), "imac", NEVER);
    for (no_key, fail, why) in [
        (
            true,
            None,
            "This Mac's node key is gone from the Keychain. Unpair, then pair again",
        ),
        (false, Some("own_key"), "own_key refused"),
    ] {
        w.lock().unwrap().no_key = no_key;
        w.lock().unwrap().fail = fail;
        let m = on_welcome(
            &e,
            dir.path(),
            "imac",
            &welcome("1.2.0", true).unwrap(),
            NEVER,
        );
        assert!(matches!(m.state, State::Paired { .. }), "{why}: {m:?}");
        assert_eq!(m.problem.as_deref(), Some(why));
        assert_eq!(Machines::new(dir.path()).get("imac"), m, "saved as shown");
        assert_eq!(m.key.as_deref(), Some(IMAC));
    }
    let log = std::fs::read_to_string(dir.path().join(LOG_FILE)).unwrap();
    assert!(!log.contains("\"welcome\""), "nothing refused: {log}");
    // Once the Keychain answers again, the next welcome clears it.
    w.lock().unwrap().no_key = false;
    w.lock().unwrap().fail = None;
    let m = on_welcome(
        &e,
        dir.path(),
        "imac",
        &welcome("1.2.0", true).unwrap(),
        NEVER,
    );
    assert_eq!(m.problem, None);
    assert_eq!(Machines::new(dir.path()).get("imac").problem, None);
}

#[test]
fn the_agent_starts_at_login_and_again_after_a_crash_but_not_after_a_clean_exit() {
    let p = plist(Path::new("/Users/a&b"));
    assert!(p.contains("<key>Label</key>\n\t<string>is.yoke.yoked</string>"));
    assert!(p.contains(
        "<string>/Users/a&amp;b/.yoke/yoked/bin/yoked</string>\n\t\t<string>run</string>"
    ));
    assert!(p.contains("<key>RunAtLoad</key>\n\t<true/>"));
    assert!(
        p.contains("<key>KeepAlive</key>\n\t<dict>\n\t\t<key>SuccessfulExit</key>\n\t\t<false/>")
    );
    assert!(!p.contains("a&b"), "every & escaped");
}

#[test]
fn a_node_that_refuses_this_mac_fails_the_pairing_and_an_update() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    w.lock().unwrap().refuse = true;
    let m = pair(&ends(&w), dir.path(), "imac", NEVER);
    assert_eq!(
        m.state,
        State::Failed {
            step: Step::Welcome,
            reason: "The node there runs for another Mac".into()
        }
    );
    assert!(m.done.is_empty());
    w.lock().unwrap().refuse = false;
    let e = ends(&w);
    pair(&e, dir.path(), "imac", NEVER);
    w.lock().unwrap().refuse = true;
    let m = update(&e, dir.path(), "imac", NEVER);
    assert_eq!(
        m.problem.as_deref(),
        Some("The node there runs for another Mac")
    );
}

#[test]
fn a_welcome_this_app_cant_read_fails_the_pairing_at_once_with_why() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    w.lock().unwrap().garbled = true;
    let m = pair(&ends(&w), dir.path(), "imac", NEVER);
    assert_eq!(
        m.state,
        State::Failed {
            step: Step::Welcome,
            reason: "Yoke's node there answered in a form this version of Yoke can't read".into()
        }
    );
    assert!(m.done.is_empty());
    let asked = w
        .lock()
        .unwrap()
        .calls
        .iter()
        .filter(|c| *c == "welcome")
        .count();
    assert_eq!(asked, 1, "asked once, not until the deadline");
}

#[test]
fn a_node_that_cant_run_fails_the_pairing_at_once() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    w.lock().unwrap().cant_run = true;
    let m = pair(&ends(&w), dir.path(), "imac", NEVER);
    assert_eq!(
        m.state,
        State::Failed {
            step: Step::Welcome,
            reason: "Yoke's node is on the Mac but can't run there".into()
        }
    );
    let asked = w
        .lock()
        .unwrap()
        .calls
        .iter()
        .filter(|c| *c == "welcome")
        .count();
    assert_eq!(asked, 1);
}

#[test]
fn versions_compare_by_number() {
    assert!(older("0.1.9", "0.1.10"));
    assert!(!older("0.1.10", "0.1.9"));
    assert!(!older("1.2.0", "1.2.0"));
    assert!(older("v1.2", "1.2.1"));
}
