use super::*;
use std::sync::{Arc, Mutex};

/// Every call any stand-in saw, in order, and which one should fail.
#[derive(Default)]
struct World {
    calls: Vec<String>,
    fail: Option<&'static str>,
    /// What the node answers `connect` with, one per ask; the last one repeats. Empty means no
    /// node runs.
    welcomes: Vec<Option<Welcome>>,
    settings: Option<String>,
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

/// The lines a node prints for `yoked call` answering pairing's `connect` with `w`.
fn answer(w: &Welcome) -> String {
    let ours = [contract::PROTOCOL_MIN, contract::PROTOCOL_MAX];
    let msg = if w.compatible {
        let c = contract::Connected {
            version: contract::PROTOCOL_MAX,
            versions: ours,
            node: w.version.clone(),
            mac: "imac".into(),
            methods: vec!["attach".into()],
            key: w.key.clone(),
        };
        contract::Message::ok(CONNECT_ID, serde_json::to_value(c).unwrap())
    } else {
        let theirs = [contract::PROTOCOL_MAX + 1, contract::PROTOCOL_MAX + 1];
        let mut m = contract::Message::error(CONNECT_ID, "no version in common");
        if let contract::Message::Response { body, .. } = &mut m {
            body.insert("versions".into(), serde_json::json!(theirs));
        }
        m
    };
    format!("{}\n", msg.to_line())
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
    fn remove_all(&self, _: &str) -> Result<(), String> {
        call(&self.0, "remove_all")
    }
    fn call(&self, _: &str, input: &str) -> Result<Call, String> {
        // Pairing sends exactly one `connect`, with the versions this app speaks.
        let Ok(contract::Message::Request { id, method, params }) =
            contract::Message::parse(input.trim_end())
        else {
            panic!("not a request: {input}")
        };
        assert_eq!((id.as_str(), method.as_str()), (CONNECT_ID, "connect"));
        let c: contract::Connect = serde_json::from_value(params.into()).unwrap();
        assert_eq!(c.versions, [contract::PROTOCOL_MIN, contract::PROTOCOL_MAX]);
        assert_eq!(c.client, "1.2.0");
        let mut w = self.0.lock().unwrap();
        w.calls.push("welcome".into());
        if w.cant_run {
            return Ok(Call::CantRun);
        }
        if w.garbled {
            return Ok(Call::Answered("something else\n".into()));
        }
        let next = if w.welcomes.len() > 1 {
            w.welcomes.remove(0)
        } else {
            w.welcomes.first().cloned().flatten()
        };
        Ok(match next {
            Some(n) => Call::Answered(answer(&n)),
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
    fn projects(&self, host: &str) -> Result<Vec<String>, String> {
        assert_eq!(host, "imac");
        Ok(vec!["/Users/a/site".into()])
    }
}

struct K(W);
impl Keys for K {
    fn own(&self) -> Result<String, String> {
        call(&self.0, "own_key").map(|()| OWN.into())
    }
}

/// The answer to `connect` of a node that can't read its Keychain, so shows no key.
fn welcome(version: &str, compatible: bool) -> Option<Welcome> {
    Some(Welcome {
        version: version.into(),
        compatible,
        key: None,
    })
}

/// A `welcome` that shows the node's key.
fn keyed(version: &str, compatible: bool, key: &str) -> Option<Welcome> {
    Some(Welcome {
        key: Some(key.into()),
        ..welcome(version, compatible).unwrap()
    })
}

fn ends(w: &W) -> Ends {
    Ends {
        remote: Box::new(M(w.clone())),
        yoked: Box::new(Y),
        keys: Box::new(K(w.clone())),
        deadline: Duration::from_millis(300),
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

/// Pair imac, whose node shows its key, which pins it.
fn paired(w: &W, e: &Ends, dir: &Path) {
    w.lock().unwrap().welcomes = vec![keyed("1.2.0", true, IMAC)];
    let m = pair(e, dir, "imac", NEVER);
    assert_eq!(m.key.as_deref(), Some(IMAC));
}
const NEVER: &dyn Fn() -> bool = &|| false;

#[test]
fn pairing_runs_each_step_in_order_and_writes_the_nodes_files_as_its_contract_says() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![keyed("1.2.0", true, IMAC)]);
    let m = pair(&ends(&w), dir.path(), "imac", NEVER);
    assert_eq!(
        m.state,
        State::Paired {
            version: "1.2.0".into()
        }
    );
    assert_eq!(m.key.as_deref(), Some(IMAC), "its key is pinned");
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
    assert_eq!(
        w.settings.as_deref(),
        Some(format!(r#"{{"owner":"{OWN}","projects":["/Users/a/site"]}}"#).as_str()),
        "the owner is this Mac's node key"
    );
    assert_eq!(
        w.plist.as_deref(),
        Some(contract::launchd_plist(Path::new("@HOME@")).as_str())
    );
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
fn a_paired_mac_answering_with_another_key_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    let e = ends(&w);
    paired(&w, &e, dir.path());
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
    assert_eq!(calls(&w), ["install", "restart_agent", "welcome"]);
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
    assert_eq!(calls(&w), ["install", "restart_agent", "welcome"]);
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
    assert_eq!(calls(&w), ["install", "restart_agent"]);
    w.lock().unwrap().calls.clear();
    on_welcome(&e, dir.path(), "imac", &old, NEVER);
    assert!(calls(&w).is_empty(), "no second update within the hour");
    // Stop holds an update back too.
    let rows = Machines::new(dir.path());
    let mut row = rows.get("imac");
    row.tried = 0;
    rows.put(&row).unwrap();
    w.lock().unwrap().calls.clear();
    on_welcome(&e, dir.path(), "imac", &old, &|| true);
    assert!(calls(&w).is_empty());
}

#[test]
fn unpair_forgets_the_key_and_removes_the_node_and_logs_its_undo() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    let e = ends(&w);
    paired(&w, &e, dir.path());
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
    paired(&w, &e, dir.path());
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
    m.state = State::Pairing { step: Step::Copy };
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
fn a_mac_whose_key_changed_is_neither_paired_nor_updated_until_it_is_unpaired() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    let e = ends(&w);
    paired(&w, &e, dir.path());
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
fn unpair_tried_again_after_a_leftover_logs_what_it_did_this_time() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    let e = ends(&w);
    paired(&w, &e, dir.path());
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
fn a_paired_node_is_pinned_the_first_time_it_shows_a_valid_key() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    let e = ends(&w);
    pair(&e, dir.path(), "imac", NEVER);
    let m = on_welcome(
        &e,
        dir.path(),
        "imac",
        &keyed("1.2.0", true, IMAC).unwrap(),
        NEVER,
    );
    assert_eq!(m.key.as_deref(), Some(IMAC));
    assert_eq!(
        Machines::new(dir.path()).get("imac").key.as_deref(),
        Some(IMAC)
    );
    let log = std::fs::read_to_string(dir.path().join(LOG_FILE)).unwrap();
    assert!(log.contains("pinned its key"));
    // A node that can't read its Keychain shows no key: the pin stays and the Mac stays paired.
    let m = update(&e, dir.path(), "imac", NEVER);
    assert!(matches!(m.state, State::Paired { .. }));
    assert_eq!(m.problem, None);
    assert_eq!(m.key.as_deref(), Some(IMAC));
}

#[test]
fn a_node_that_shows_no_key_pairs_on_sshs_check_and_the_log_says_so() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    let m = pair(&ends(&w), dir.path(), "imac", NEVER);
    assert!(matches!(m.state, State::Paired { .. }));
    assert_eq!(m.key, None);
    let log = std::fs::read_to_string(dir.path().join(LOG_FILE)).unwrap();
    assert!(log.contains("SSH's host check says which Mac it is"));
}

#[test]
fn pairing_pins_the_first_key_shown_even_when_the_reinstalled_node_shows_none() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![keyed("1.1.0", true, IMAC), welcome("1.2.0", true)]);
    let m = pair(&ends(&w), dir.path(), "imac", NEVER);
    assert_eq!(m.key.as_deref(), Some(IMAC));
    // Another key after the reinstall fails the pairing.
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![
        keyed("1.1.0", true, IMAC),
        keyed("1.2.0", true, OTHER),
    ]);
    let m = pair(&ends(&w), dir.path(), "imac", NEVER);
    assert_eq!(
        m.state,
        State::Failed {
            step: Step::Welcome,
            reason: "The node answered with another key".into()
        }
    );
}

#[test]
fn a_key_that_isnt_valid_fails_the_pairing_before_and_after_a_reinstall() {
    let bad = || keyed("1.2.0", true, "c2hvcnQ");
    for answers in [vec![bad()], vec![welcome("1.1.0", true), bad()]] {
        let dir = tempfile::tempdir().unwrap();
        let m = pair(&ends(&world(answers)), dir.path(), "imac", NEVER);
        assert_eq!(
            m.state,
            State::Failed {
                step: Step::Welcome,
                reason: "The node answered without a valid key".into()
            }
        );
        assert_eq!(m.key, None);
    }
}

#[test]
fn an_update_pins_the_first_key_shown_and_refuses_another() {
    let dir = tempfile::tempdir().unwrap();
    let w = world(vec![welcome("1.2.0", true)]);
    let e = ends(&w);
    pair(&e, dir.path(), "imac", NEVER);
    w.lock().unwrap().welcomes = vec![keyed("1.2.0", true, IMAC)];
    let m = update(&e, dir.path(), "imac", NEVER);
    assert_eq!(m.key.as_deref(), Some(IMAC));
    w.lock().unwrap().welcomes = vec![keyed("1.2.0", true, OTHER)];
    let m = update(&e, dir.path(), "imac", NEVER);
    assert_eq!(m.state, State::KeyChanged);
    assert_eq!(m.key.as_deref(), Some(IMAC), "the pin stays");
    assert_eq!(Machines::new(dir.path()).get("imac"), m);
}

#[test]
fn a_malformed_key_is_refused_on_a_mac_with_no_key_pinned() {
    let short = || keyed("1.2.0", true, "c2hvcnQ");
    for updating in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let w = world(vec![welcome("1.2.0", true)]);
        let e = ends(&w);
        assert_eq!(pair(&e, dir.path(), "imac", NEVER).key, None);
        w.lock().unwrap().welcomes = vec![short()];
        let m = if updating {
            update(&e, dir.path(), "imac", NEVER)
        } else {
            on_welcome(&e, dir.path(), "imac", &short().unwrap(), NEVER)
        };
        assert_eq!((m.state, m.key), (State::KeyChanged, None), "{updating}");
    }
}

#[test]
fn connect_is_read_from_the_nodes_lines_as_the_contract_writes_them() {
    let ok = answer(&welcome("1.3.0", true).unwrap());
    let w = read_connected(&format!("{{\"event\": 4, \"kind\": \"x\"}}\n{ok}")).unwrap();
    assert_eq!(
        (w.version.as_str(), w.compatible, w.key),
        ("1.3.0", true, None)
    );
    let none = read_connected(&answer(&welcome("", false).unwrap())).unwrap();
    assert!(!none.compatible);
    let keyed = read_connected(&answer(&keyed("1.3.0", true, IMAC).unwrap())).unwrap();
    assert_eq!(keyed.key.as_deref(), Some(IMAC));
    let refused = contract::Message::error(CONNECT_ID, "connect sends versions").to_line();
    assert!(read_connected(&refused).is_err());
    let other = contract::Message::ok("someone-else", serde_json::json!({})).to_line();
    assert!(read_connected(&other).is_err());
    assert!(read_connected("").is_err());
    let thin = contract::Message::ok(CONNECT_ID, serde_json::json!({"node": "1.3.0"})).to_line();
    assert!(read_connected(&thin).is_err(), "ok, but not a Connected");
    let line = connect_line("1.2.0");
    assert!(
        line.ends_with('\n') && !line.trim_end().contains('\n'),
        "one line"
    );
}

#[test]
fn versions_compare_by_number() {
    assert!(older("0.1.9", "0.1.10"));
    assert!(!older("0.1.10", "0.1.9"));
    assert!(!older("1.2.0", "1.2.0"));
    assert!(older("v1.2", "1.2.1"));
}
