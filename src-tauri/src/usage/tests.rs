use super::*;
use std::cell::RefCell;

const KEY: Option<&str> = Some("phc_test");
/// 2027-03-01 09:00:00 UTC.
const T: i64 = 1_803_891_600;

fn now(at: i64, day: &str) -> Now {
    Now {
        at,
        day: day.into(),
    }
}

fn open(dir: &Path, default_on: bool, version: &str) -> Usage {
    Usage::with(dir, KEY, default_on, version, 26)
}

fn setup() -> Setup {
    Setup {
        projects: 3.into(),
        agents: 12.into(),
        people: 1.into(),
        agent_kinds: vec![AgentKind::Claude, AgentKind::Codex],
        signed_in: true,
        ai_on: false,
    }
}

/// The names of the events one send holds, and how it ended.
fn send(u: &Usage, at: &Now) -> Option<Vec<String>> {
    let names = RefCell::new(None);
    u.send_once(at, &|| false, &|body| {
        let batch = body["batch"].as_array().unwrap();
        *names.borrow_mut() = Some(
            batch
                .iter()
                .map(|e| e["event"].as_str().unwrap().to_string())
                .collect(),
        );
        Sent::Taken
    });
    names.into_inner()
}

#[test]
fn sharing_starts_off() {
    assert_eq!([ON_BY_DEFAULT], [false]);
}

#[test]
fn a_whole_request_holds_only_what_the_list_says() {
    let dir = tempfile::tempdir().unwrap();
    let u = open(dir.path(), false, "0.1.36");
    let day = now(T, "2027-03-01");
    u.launch(&day, false);
    u.set(true, &day, false).unwrap();
    u.used(setup(), &day, false);
    u.count(Feature::MessageSent, &day, false);
    u.count(Feature::MessageSent, &day, false);
    let mut body = Value::Null;
    let seen = RefCell::new(&mut body);
    u.send_once(&now(T + 86_400, "2027-03-02"), &|| false, &|b| {
        **seen.borrow_mut() = b.clone();
        Sent::Taken
    });
    let id = body["batch"][0]["distinct_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(id.len(), 36);
    for e in body["batch"].as_array_mut().unwrap() {
        assert_eq!(e["distinct_id"], json!(id));
        assert_eq!(e["uuid"].as_str().unwrap().len(), 36);
        e["uuid"] = json!("u");
        e["distinct_id"] = json!("id");
    }
    let event = |name: &str, time: &str, own: Value| {
        let mut p = json!({
            "yoke_version": "0.1.36", "macos": 26, "chip": chip(),
            "$process_person_profile": false, "$geoip_disable": true,
        });
        p.as_object_mut()
            .unwrap()
            .extend(own.as_object().unwrap().clone());
        json!({"event": name, "distinct_id": "id", "uuid": "u", "timestamp": time, "properties": p})
    };
    assert_eq!(
        body,
        json!({"api_key": "phc_test", "batch": [
            event("mac_installed", "2027-03-01T09:00:00Z", json!({})),
            event("mac_launched", "2027-03-01T09:00:00Z", json!({})),
            event("mac_day", "2027-03-01T12:00:00Z", json!({
                "projects": "2-5", "agents": "6-20", "people": "1",
                "agent_kinds": ["claude", "codex"], "signed_in": true, "ai_on": false,
            })),
            event("mac_feature_used", "2027-03-01T12:00:00Z",
                json!({"feature": "message_sent", "times": 2})),
        ]})
    );
}

#[test]
fn nothing_is_counted_without_a_choice_a_key_or_while_stopped() {
    let day = now(T, "2027-03-01");
    let later = now(T + 86_400, "2027-03-02");
    let quiet = |u: &Usage, stopped: bool| {
        u.launch(&day, stopped);
        u.noted(&day, stopped).unwrap();
        u.count(Feature::Chat, &day, stopped);
        u.used(setup(), &day, stopped);
        let s = u.saved().clone();
        assert_eq!((s.id, s.days.len(), s.waiting.len()), (None, 0, 0));
        assert_eq!(send(u, &later), None);
    };
    let dir = tempfile::tempdir().unwrap();
    quiet(&open(dir.path(), false, "0.1.36"), false);
    let dir = tempfile::tempdir().unwrap();
    quiet(&open(dir.path(), true, "0.1.36"), true);
    let dir = tempfile::tempdir().unwrap();
    let none = Usage::with(dir.path(), None, true, "0.1.36", 26);
    quiet(&none, false);
    assert!(none.set(true, &day, false).is_err());
    assert_eq!(
        none.view(),
        View {
            available: false,
            on: false,
            ask: false,
            sent: false
        }
    );
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
}

#[test]
fn on_by_default_waits_for_the_note_and_for_time_to_read_it() {
    let dir = tempfile::tempdir().unwrap();
    let u = open(dir.path(), true, "0.1.36");
    let day = now(T, "2027-03-01");
    u.launch(&day, false);
    u.count(Feature::Chat, &day, false);
    let s = u.saved().clone();
    assert_eq!((s.waiting.len(), s.days.len()), (0, 0));
    u.noted(&day, false).unwrap();
    assert!(u.view().ask, "the note stays until it is answered");
    assert_eq!(send(&u, &now(T + 599, "2027-03-01")), None);
    assert_eq!(
        send(&u, &now(T + 600, "2027-03-01")).unwrap(),
        ["mac_installed", "mac_launched"]
    );
}

#[test]
fn turning_it_off_deletes_the_id_and_what_waits_and_on_again_makes_another() {
    let dir = tempfile::tempdir().unwrap();
    let u = open(dir.path(), false, "0.1.36");
    let day = now(T, "2027-03-01");
    u.set(true, &day, false).unwrap();
    u.count(Feature::Board, &day, false);
    let first = u.saved().id.clone().unwrap();
    u.set(false, &day, false).unwrap();
    let file = std::fs::read_to_string(dir.path().join(FILE)).unwrap();
    assert!(!file.contains(&first) && !file.contains("board"), "{file}");
    u.count(Feature::Board, &day, false);
    assert_eq!(send(&u, &now(T + 86_400, "2027-03-02")), None);
    assert_eq!(
        open(dir.path(), true, "0.1.36").view(),
        View {
            available: true,
            on: false,
            ask: false,
            sent: false
        },
        "off stays off, whatever the default"
    );
    u.set(true, &day, false).unwrap();
    assert_ne!(u.saved().id.clone().unwrap(), first);
    assert_eq!(send(&u, &day).unwrap(), ["mac_first_counted"]);
}

#[test]
fn turned_off_while_a_batch_is_on_its_way_nothing_comes_back() {
    let dir = tempfile::tempdir().unwrap();
    let u = open(dir.path(), false, "0.1.36");
    let day = now(T, "2027-03-01");
    u.set(true, &day, false).unwrap();
    u.send_once(&day, &|| false, &|_| {
        u.set(false, &day, false).unwrap();
        Sent::Refused("no answer from PostHog".into())
    });
    let s = u.saved().clone();
    assert_eq!((s.id, s.waiting.len()), (None, 0));
}

#[test]
fn off_that_cannot_be_saved_still_holds_and_says_so() {
    let dir = tempfile::tempdir().unwrap();
    let u = open(dir.path(), false, "0.1.36");
    let day = now(T, "2027-03-01");
    u.set(true, &day, false).unwrap();
    // A folder in the file's place refuses the write.
    std::fs::remove_file(dir.path().join(FILE)).unwrap();
    std::fs::create_dir(dir.path().join(FILE)).unwrap();
    assert_eq!(
        u.set(false, &day, false).unwrap_err(),
        "Off until you quit Yoke, but that couldn't be saved. Try again."
    );
    assert!(!u.view().on);
    let u = open(dir.path(), false, "0.1.36");
    assert!(u.set(true, &day, false).is_err());
    assert!(!u.view().on, "on that wasn't saved isn't on");
    std::fs::remove_dir(dir.path().join(FILE)).unwrap();
    u.set(true, &day, false).unwrap();
    assert_eq!(
        send(&u, &day).unwrap(),
        ["mac_first_counted", "mac_launched"],
        "a launch that wasn't saved is counted once it can be"
    );
}

#[test]
fn an_unreadable_choice_counts_as_off() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join(FILE), "{").unwrap();
    let v = open(dir.path(), true, "0.1.36").view();
    assert_eq!((v.on, v.ask), (false, false));
}

#[test]
fn an_update_is_told_once_and_an_older_mac_is_not_an_install() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("projects.json"), "[]").unwrap();
    let day = now(T, "2027-03-01");
    let u = open(dir.path(), false, "0.1.36");
    u.launch(&day, false);
    u.set(true, &day, false).unwrap();
    assert_eq!(
        send(&u, &day).unwrap(),
        ["mac_first_counted", "mac_launched"]
    );
    let u = open(dir.path(), false, "0.1.37");
    u.launch(&day, false);
    let s = u.saved().clone();
    assert_eq!(
        s.waiting[0].what,
        What::Updated {
            from: Version(0, 1, 36)
        }
    );
    assert_eq!(send(&u, &day).unwrap(), ["mac_updated", "mac_launched"]);
    let u = open(dir.path(), false, "0.1.37");
    u.launch(&day, false);
    assert_eq!(send(&u, &day).unwrap(), ["mac_launched"]);
}

#[test]
fn what_could_not_go_is_tried_again_for_a_week_and_only_what_left_is_logged() {
    let dir = tempfile::tempdir().unwrap();
    let u = open(dir.path(), false, "0.1.36");
    let day = now(T, "2027-03-01");
    u.set(true, &day, false).unwrap();
    let log = dir.path().join(SENT);
    u.send_once(&day, &|| false, &|_| Sent::Unreachable);
    assert!(!u.view().sent);
    u.send_once(&day, &|| false, &|_| {
        Sent::Refused("PostHog answered 500".into())
    });
    assert_eq!(send(&u, &day).unwrap(), ["mac_installed", "mac_launched"]);
    assert_eq!(send(&u, &day), None, "taken once, so it doesn't go again");
    let lines: Vec<Value> = std::fs::read_to_string(&log)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines.len(), 4);
    assert_eq!(
        (&lines[1]["taken"], &lines[3]["taken"]),
        (&json!(false), &json!(true))
    );
    assert_eq!(lines[2]["events"][0]["event"], "mac_installed");
    assert!(u.view().sent);
    u.count(Feature::Chat, &day, false);
    assert_eq!(send(&u, &now(T + 9 * 86_400, "2027-03-10")), None);
}

#[test]
fn a_stop_holds_a_send() {
    let dir = tempfile::tempdir().unwrap();
    let u = open(dir.path(), false, "0.1.36");
    let day = now(T, "2027-03-01");
    u.set(true, &day, false).unwrap();
    let sent = u.send_once(&day, &|| true, &|_| panic!("sent while stopped"));
    assert_eq!(sent, None);
}

#[test]
fn only_a_public_project_key_in_the_installed_apps_folder_counts() {
    assert_eq!(project_key(Some(" phc_abc\n")), Some("phc_abc"));
    assert_eq!(project_key(Some("phx_abc")), None);
    assert_eq!(project_key(Some("")), None);
    assert_eq!(project_key(None), None);
    let home = tempfile::tempdir().unwrap();
    let dev = home
        .path()
        .join("Library/Application Support/is.yoke.app.dev");
    assert_eq!(Usage::open(&dev, home.path(), "0.1.36").key, None);
}

#[test]
fn small_readers() {
    assert_eq!(main_version("macos 26.1 aarch64"), 26);
    assert_eq!(main_version("macos"), 0);
    assert_eq!(noon("2027-03-01"), Some(1_803_902_400));
    assert_eq!(noon("2028-02-29"), Some(1_835_438_400));
    assert_eq!(noon("2027-13-01"), None);
    let ranges: Vec<Value> = [0, 1, 2, 5, 6, 20, 21]
        .map(|n: usize| json!(Range::from(n)))
        .into();
    assert_eq!(
        json!(ranges),
        json!(["0", "1", "2-5", "2-5", "6-20", "6-20", "21+"])
    );
    assert!(serde_json::from_str::<Feature>("\"Ada's project\"").is_err());
}

#[test]
fn a_post_reads_the_answer() {
    use std::io::{Read, Write};
    let answer = |status: &'static str| {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/batch/", l.local_addr().unwrap());
        // one-shot: a stand-in server that answers one request.
        let t = std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut got = Vec::new();
            let mut buf = [0u8; 1024];
            while !String::from_utf8_lossy(&got).contains("{\"batch\":[]}") {
                let n = s.read(&mut buf).unwrap();
                got.extend_from_slice(&buf[..n]);
            }
            write!(s, "HTTP/1.1 {status}\r\nContent-Length: 0\r\n\r\n").unwrap();
        });
        let sent = post_to(&url, &json!({"batch": []}));
        t.join().unwrap();
        (sent, url)
    };
    let (sent, gone) = answer("200 OK");
    assert_eq!(sent, Sent::Taken);
    assert_eq!(
        answer("400 Bad Request").0,
        Sent::Refused("PostHog answered 400".into())
    );
    assert_eq!(post_to(&gone, &json!({"batch": []})), Sent::Unreachable);
}

#[test]
fn what_waits_survives_a_restart_and_an_event_of_another_version_goes_alone() {
    let dir = tempfile::tempdir().unwrap();
    let day = now(T, "2027-03-01");
    let u = open(dir.path(), false, "0.1.36");
    u.launch(&day, false);
    u.set(true, &day, false).unwrap();
    u.used(setup(), &day, false);
    u.count(Feature::Board, &day, false);
    u.count(Feature::Chat, &now(T + 86_400, "2027-03-02"), false);
    let u = open(dir.path(), false, "0.1.37");
    u.launch(&now(T + 86_400, "2027-03-02"), false);
    let held = u.saved().clone();
    assert_eq!((held.waiting.len(), held.days.len()), (6, 1));
    assert_eq!(open(dir.path(), false, "0.1.37").saved().clone(), held);

    let file = dir.path().join(FILE);
    let text = std::fs::read_to_string(&file)
        .unwrap()
        .replace("\"board\"", "\"gone\"")
        .replace("\"chat\"", "\"gone\"");
    std::fs::write(&file, text).unwrap();
    let u = open(dir.path(), false, "0.1.37");
    assert!(u.view().on, "the choice stays");
    let s = u.saved().clone();
    assert_eq!((s.waiting.len(), s.id), (5, held.id));
    assert_eq!(s.days["2027-03-02"].features.len(), 0);
}

#[test]
fn a_day_whose_setup_was_never_read_says_nothing_of_it() {
    let dir = tempfile::tempdir().unwrap();
    let u = open(dir.path(), false, "0.1.36");
    let day = now(T, "2027-03-01");
    u.set(true, &day, false).unwrap();
    u.count(Feature::Board, &day, false);
    assert_eq!(
        send(&u, &now(T + 86_400, "2027-03-02")).unwrap(),
        ["mac_installed", "mac_launched", "mac_feature_used"]
    );
}

#[test]
fn the_record_of_what_was_sent_outlives_the_id() {
    let dir = tempfile::tempdir().unwrap();
    let u = open(dir.path(), false, "0.1.36");
    let day = now(T, "2027-03-01");
    u.set(true, &day, false).unwrap();
    let id = u.saved().id.clone().unwrap();
    send(&u, &day).unwrap();
    u.set(false, &day, false).unwrap();
    let read = |f: &str| std::fs::read_to_string(dir.path().join(f)).unwrap();
    assert_eq!(
        (read(FILE).contains(&id), read(SENT).contains(&id)),
        (false, true)
    );
}

#[test]
fn an_id_that_isnt_one_never_goes() {
    let dir = tempfile::tempdir().unwrap();
    let day = now(T, "2027-03-01");
    let u = open(dir.path(), false, "0.1.36");
    u.set(true, &day, false).unwrap();
    let mut file: Value = read_json(&dir.path().join(FILE)).unwrap().unwrap();
    file["id"] = json!("ada@example.com");
    file["waiting"][0]["uuid"] = json!("Ada's note");
    write_json(&dir.path().join(FILE), &file).unwrap();
    let u = open(dir.path(), false, "0.1.36");
    u.launch(&day, false);
    u.send_once(&day, &|| false, &|body| {
        let text = body.to_string();
        assert!(!text.contains("ada@") && !text.contains("Ada's"), "{text}");
        Sent::Taken
    })
    .unwrap();
}

#[test]
fn nothing_goes_that_cannot_be_recorded() {
    let dir = tempfile::tempdir().unwrap();
    let day = now(T, "2027-03-01");
    let u = open(dir.path(), false, "0.1.36");
    u.set(true, &day, false).unwrap();
    std::fs::create_dir(dir.path().join(SENT)).unwrap();
    assert_eq!(send(&u, &day), None);
    std::fs::remove_dir(dir.path().join(SENT)).unwrap();
    u.send_once(&day, &|| false, &|body| {
        let kept = std::fs::read_to_string(dir.path().join(SENT)).unwrap();
        let kept: Value = serde_json::from_str(&kept).unwrap();
        assert_eq!(kept["events"], body["batch"], "on disk before it goes");
        Sent::Unreachable
    });
    assert!(!u.view().sent, "what never left is not kept as sent");
    assert_eq!(send(&u, &day).unwrap(), ["mac_installed", "mac_launched"]);
}
