use super::*;
use std::cell::RefCell;

const URL: Option<&str> = Some("https://events.test");
/// 2027-03-01 09:00:00 UTC.
const T: i64 = 1_803_891_600;

fn now(at: i64, day: &str) -> Now {
    Now {
        at,
        day: day.into(),
    }
}

fn open(dir: &Path, default_on: bool, version: &str) -> Usage {
    Usage::with(dir, URL, default_on, version, 26)
}

fn setup() -> Setup {
    Setup {
        projects: 3.into(),
        agents: 12.into(),
        people: 1.into(),
        agent_kinds: vec![AgentKind::Claude, AgentKind::Codex],
        signed_in: true,
        ai: false,
        voice: Some(true),
    }
}

/// The names of the events one send holds, and how it ended.
fn send(u: &Usage, at: &Now) -> Option<Vec<String>> {
    let names = RefCell::new(None);
    u.send_once(at, &|| false, &|body| {
        let batch = body["events"].as_array().unwrap();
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
fn sharing_starts_on() {
    assert_eq!([ON_BY_DEFAULT], [true]);
}

#[test]
fn a_whole_request_holds_only_what_the_list_says() {
    let dir = tempfile::tempdir().unwrap();
    let u = open(dir.path(), false, "0.1.36");
    let day = now(T + 1234, "2027-03-01");
    u.launch(&day, false);
    u.set(true, &day, false).unwrap();
    u.used(setup(), &day, false);
    // The same hour again, then two later ones.
    for later in [60, 3600, 7200] {
        u.used(setup(), &now(T + 1234 + later, "2027-03-01"), false);
    }
    u.count(Feature::MessageSent, &day, false);
    u.count(Feature::MessageSent, &day, false);
    for feature in [
        Feature::PageMadePublic,
        Feature::Search,
        Feature::InboxItemAnswered,
        Feature::SettingsOnePassword,
        Feature::SettingsToolPathsOnThisMac,
    ] {
        u.count(feature, &day, false);
    }
    for kind in [
        Problem::DeployFailed,
        Problem::UpdateFailed,
        Problem::SignInFailed,
        Problem::UpdateFailed,
    ] {
        u.problem(kind, &day, false);
    }
    let body = RefCell::new(Value::Null);
    u.send_once(&now(T + 86_400, "2027-03-02"), &|| false, &|b| {
        *body.borrow_mut() = b.clone();
        Sent::Taken
    });
    let mut body = body.into_inner();
    assert!(is_id(body["id"].as_str().unwrap()));
    body["id"] = json!("id");
    assert_eq!(
        body,
        json!({"v": 1, "source": "mac", "id": "id", "app": "0.1.36", "os": "26", "chip": chip(), "events": [
            {"event": "app_installed", "at": "2027-03-01T09:00:00Z"},
            {"event": "app_launched", "at": "2027-03-01T09:00:00Z"},
            {"event": "app_day", "at": "2027-03-01T12:00:00Z",
                "projects": "2-5", "agents": "6-20", "people": "1",
                "agent_kinds": ["claude", "codex"], "signed_in": true, "ai": false,
                "voice": true, "hours": 3},
            {"event": "app_problem", "at": "2027-03-01T12:00:00Z", "kind": "update_failed"},
            {"event": "app_problem", "at": "2027-03-01T12:00:00Z", "kind": "sign_in_failed"},
            {"event": "app_problem", "at": "2027-03-01T12:00:00Z", "kind": "deploy_failed"},
            {"event": "app_feature_used", "at": "2027-03-01T12:00:00Z",
                "feature": "message_sent", "count": 2},
            {"event": "app_feature_used", "at": "2027-03-01T12:00:00Z",
                "feature": "page_made_public", "count": 1},
            {"event": "app_feature_used", "at": "2027-03-01T12:00:00Z",
                "feature": "search", "count": 1},
            {"event": "app_feature_used", "at": "2027-03-01T12:00:00Z",
                "feature": "inbox_item_answered", "count": 1},
            {"event": "app_feature_used", "at": "2027-03-01T12:00:00Z",
                "feature": "settings_1password", "count": 1},
            {"event": "app_feature_used", "at": "2027-03-01T12:00:00Z",
                "feature": "settings_tool_paths_on_this_mac", "count": 1},
        ]})
    );
}

/// Every word `T` is read from, by serde's own list of them, so one added or renamed is here too.
fn words<T: serde::de::DeserializeOwned>(unknown: Value) -> Vec<String> {
    let Err(e) = serde_json::from_value::<T>(unknown) else {
        panic!("a word that isn't one was taken");
    };
    let e = e.to_string();
    let (_, known) = e.split_once("expected ").unwrap();
    known
        .split('`')
        .skip(1)
        .step_by(2)
        .map(Into::into)
        .collect()
}

/// The same words as `T` writes them, which is how they go.
fn written<T: serde::de::DeserializeOwned + Serialize>() -> Vec<String> {
    (words::<T>(json!("?")).into_iter())
        .map(|w| serde_json::from_value::<T>(json!(w)).unwrap())
        .map(|w| json!(w).as_str().unwrap().to_string())
        .collect()
}

/// Written out from the Mac's lists in yoke.is's src/app-events.js (yoke-is/yoke-website), which
/// refuses a whole batch for one word that isn't on them. It has some the app doesn't send yet.
#[test]
fn every_word_the_app_can_send_is_one_yoke_is_takes() {
    let on = |sent: Vec<String>, taken: &[&str], least: usize| {
        assert!(sent.len() >= least, "read only {sent:?}");
        for word in sent {
            assert!(taken.contains(&word.as_str()), "yoke.is refuses {word}");
        }
    };
    // One of each event, with every field it can have.
    let events = json!([
        What::Installed,
        What::FirstCounted { why: Why::Reset },
        What::Launched,
        What::Updated {
            from: Version(0, 1, 36)
        },
        What::Day {
            setup: setup(),
            hours: Some(3)
        },
        What::Problem {
            kind: Problem::UpdateFailed
        },
        What::FeatureUsed {
            feature: Feature::Chat,
            count: 1
        },
    ]);
    let events: Vec<_> = (events.as_array().unwrap().iter())
        .map(|e| e.as_object().unwrap())
        .collect();
    let names: Vec<_> = (events.iter())
        .map(|e| e["event"].as_str().unwrap())
        .collect();
    assert_eq!(
        names,
        words::<What>(json!({"event": "?"})),
        "an event is missing above"
    );
    for event in events {
        let name = event["event"].as_str().unwrap();
        let taken: &[&str] = match name {
            "app_installed" | "app_launched" => &[],
            "app_first_counted" => &["why"],
            "app_updated" => &["from"],
            // The one event yoke.is takes with fields left out.
            "app_day" => &[
                "hours",
                "projects",
                "agents",
                "people",
                "agent_kinds",
                "signed_in",
                "voice",
                "ai",
            ],
            "app_feature_used" => &["feature", "count"],
            "app_problem" => &["kind"],
            _ => panic!("yoke.is refuses {name}"),
        };
        for field in event.keys().filter(|f| *f != "event") {
            assert!(
                taken.contains(&field.as_str()),
                "yoke.is refuses {field} in {name}"
            );
        }
        assert!(
            name == "app_day" || event.len() == taken.len() + 1,
            "{name} goes without a field yoke.is needs"
        );
    }
    on(
        written::<Feature>(),
        &[
            "chat",
            "board",
            "library",
            "memory",
            "deploy",
            "shipped",
            "inbox",
            "people",
            "settings",
            "message_sent",
            "direct_message_sent",
            "voice_used",
            "sketch_attached",
            "screenshot_taken",
            "short_recorded",
            "project_added",
            "agent_added",
            "agent_retired",
            "autonomy_changed",
            "job_changed",
            "task_created",
            "task_moved",
            "task_changed",
            "inbox_item_answered",
            "search",
            "call",
            "library_item_added",
            "memory_saved",
            "project_shared",
            "person_invited",
            "item_link_made",
            "preview_deployed",
            "page_made_public",
            "stop_used",
            "settings_accounts",
            "settings_accounts_on_your_other_macs",
            "settings_agents",
            "settings_anonymous_usage",
            "settings_appearance",
            "settings_automatic_staffing",
            "settings_autonomy",
            "settings_blogs",
            "settings_concierge",
            "settings_credits",
            "settings_disk_space",
            "settings_drag_to_capture",
            "settings_guidelines",
            "settings_help",
            "settings_idle_agents",
            "settings_integrations",
            "settings_keep_improving",
            "settings_keyboard_shortcuts",
            "settings_knightwatch_reviews",
            "settings_macs",
            "settings_memory",
            "settings_1password",
            "settings_plow",
            "settings_previews_from_removed_projects",
            "settings_pull_requests",
            "settings_push_to_talk",
            "settings_read_aloud",
            "settings_risk_levels",
            "settings_sending_messages",
            "settings_shared_projects",
            "settings_shipped_chart",
            "settings_stop_everything",
            "settings_text_replacements",
            "settings_tool_paths_on_this_mac",
            "settings_try_a_bot",
            "settings_updates",
            "settings_usage_limits",
            "settings_what_leaves_the_mac",
            "settings_your_macs",
            "settings_your_phone",
            "settings_your_voice",
        ],
        72,
    );
    on(
        written::<Problem>(),
        &["update_failed", "sign_in_failed", "deploy_failed"],
        3,
    );
    on(
        written::<AgentKind>(),
        &["claude", "codex", "gemini", "antigravity", "grok"],
        5,
    );
    on(written::<Range>(), &["0", "1", "2-5", "6-20", "21+"], 5);
    on(written::<Why>(), &["updated", "reset"], 2);
    // What those fields hold: a_whole_request_holds_only_what_the_list_says has the others.
    assert_eq!(
        json!([
            What::FirstCounted { why: Why::Reset },
            What::Updated {
                from: Version(0, 1, 36)
            }
        ]),
        json!([{"event": "app_first_counted", "why": "reset"}, {"event": "app_updated", "from": "0.1.36"}])
    );
}

#[test]
fn nothing_is_counted_without_a_choice_an_address_or_while_stopped() {
    let day = now(T, "2027-03-01");
    let later = now(T + 86_400, "2027-03-02");
    let quiet = |u: &Usage, stopped: bool| {
        u.launch(&day, stopped);
        u.noted(true, &day, stopped).unwrap();
        u.count(Feature::Chat, &day, stopped);
        u.used(setup(), &day, stopped);
        u.problem(Problem::DeployFailed, &day, stopped);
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
    u.noted(false, &day, false).unwrap();
    // Hours later, with something over it all the while.
    assert_eq!(send(&u, &now(T + 9_000, "2027-03-01")), None);
    u.noted(true, &now(T + 60, "2027-03-01"), false).unwrap();
    assert!(u.view().ask, "the note stays until it is answered");
    assert_eq!(send(&u, &now(T + 599, "2027-03-01")), None);
    assert_eq!(
        send(&u, &now(T + 600, "2027-03-01")).unwrap(),
        ["app_installed", "app_launched"]
    );
}

#[test]
fn an_unanswered_note_is_shown_again_after_a_restart_before_anything_more_counts() {
    let dir = tempfile::tempdir().unwrap();
    let day = now(T, "2027-03-01");
    let u = open(dir.path(), true, "0.1.36");
    u.launch(&day, false);
    u.noted(true, &day, false).unwrap();
    u.count(Feature::Chat, &day, false);
    let later = now(T + 86_400, "2027-03-02");
    let u = open(dir.path(), true, "0.1.37");
    u.launch(&later, false);
    u.count(Feature::Board, &later, false);
    assert_eq!(send(&u, &later), None);
    assert!(!u.saved().days.contains_key("2027-03-02"));
    u.noted(true, &later, false).unwrap();
    let read = now(T + 86_400 + READING_TIME, "2027-03-02");
    let first = ["app_installed", "app_launched", "app_feature_used"];
    assert_eq!(send(&u, &read).unwrap(), first);
    assert_eq!(
        send(&u, &read).unwrap(),
        ["app_updated", "app_launched"],
        "the update is told once the note was up, and each version's events go apart"
    );
}

#[test]
fn off_that_could_not_be_saved_is_saved_later_and_never_sends_after_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let day = now(T, "2027-03-01");
    let u = open(dir.path(), true, "0.1.36");
    u.launch(&day, false);
    u.noted(true, &day, false).unwrap();
    let file = dir.path().join(FILE);
    let kept = std::fs::read(&file).unwrap();
    std::fs::remove_file(&file).unwrap();
    std::fs::create_dir(&file).unwrap();
    u.set(false, &day, false).unwrap_err();
    std::fs::remove_dir(&file).unwrap();
    std::fs::write(&file, &kept).unwrap();
    // Yoke quits before it could be saved.
    let later = now(T + 86_400, "2027-03-02");
    let next = open(dir.path(), true, "0.1.36");
    next.launch(&later, false);
    next.count(Feature::Chat, &later, false);
    assert_eq!(send(&next, &later), None);
    assert!(next.view().ask);
    // Or it doesn't, and the next hour's look saves it.
    assert_eq!(send(&u, &later), None);
    let v = open(dir.path(), true, "0.1.36").view();
    assert_eq!((v.on, v.ask), (false, false));
}

/// The folder takes no new file, so a save fails, while one in it can still be emptied or deleted.
#[cfg(target_os = "macos")]
fn refuse_new_files(dir: &Path, refuse: bool) {
    let mut chmod = std::process::Command::new("/bin/chmod");
    if refuse {
        chmod.args(["+a", "everyone deny add_file"]);
    } else {
        chmod.arg("-N");
    }
    assert!(chmod.arg(dir).status().unwrap().success());
}

/// Sharing is on, with something counted and waiting.
#[cfg(target_os = "macos")]
fn sharing(dir: &Path, day: &Now) -> Usage {
    std::fs::write(dir.join("projects.json"), "[]").unwrap();
    let u = open(dir, true, "0.1.36");
    u.launch(day, false);
    u.noted(true, day, false).unwrap();
    u.set(true, day, false).unwrap();
    u.count(Feature::Board, day, false);
    u
}

#[cfg(target_os = "macos")]
#[test]
fn off_holds_after_a_restart_when_no_new_file_can_be_made() {
    let dir = tempfile::tempdir().unwrap();
    let day = now(T, "2027-03-01");
    let u = sharing(dir.path(), &day);
    refuse_new_files(dir.path(), true);
    assert_eq!(u.set(false, &day, false), Ok(false), "it is saved");
    assert_eq!(send(&u, &day), None);
    let later = now(T + 86_400, "2027-03-02");
    let next = open(dir.path(), true, "0.1.36");
    let v = next.view();
    assert_eq!((v.on, v.ask), (false, false));
    refuse_new_files(dir.path(), false);
    next.launch(&later, false);
    next.count(Feature::Chat, &later, false);
    assert_eq!(send(&next, &later), None);
    // On again starts over, and says it was turned off before.
    next.set(true, &later, false).unwrap();
    assert_eq!(
        next.saved().waiting[0].what,
        What::FirstCounted { why: Why::Reset }
    );
    assert_eq!(
        send(&next, &later).unwrap(),
        ["app_first_counted", "app_launched"]
    );
}

#[cfg(target_os = "macos")]
#[test]
fn off_that_can_neither_be_saved_nor_empty_the_file_shows_the_note_again() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let day = now(T, "2027-03-01");
    let u = sharing(dir.path(), &day);
    let file = dir.path().join(FILE);
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o444)).unwrap();
    refuse_new_files(dir.path(), true);
    u.set(false, &day, false).unwrap_err();
    assert_eq!(send(&u, &day), None);
    refuse_new_files(dir.path(), false);
    let later = now(T + 86_400, "2027-03-02");
    let next = open(dir.path(), true, "0.1.36");
    next.launch(&later, false);
    next.count(Feature::Chat, &later, false);
    assert_eq!(send(&next, &later), None);
    assert!(next.view().ask, "the note shows again");
}

#[cfg(target_os = "macos")]
#[test]
fn off_that_is_on_disk_stays_as_it_is_when_saving_it_again_fails() {
    let dir = tempfile::tempdir().unwrap();
    let day = now(T, "2027-03-01");
    let u = open(dir.path(), true, "0.1.36");
    u.set(true, &day, false).unwrap();
    let file = dir.path().join(FILE);
    // Off is pressed while a batch is on its way, with a folder in the file's place.
    let result = u.send_once(&day, &|| false, &|_| {
        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir(&file).unwrap();
        u.set(false, &day, false).unwrap_err();
        std::fs::remove_dir(&file).unwrap();
        Sent::Taken
    });
    assert_eq!(result, Some(Sent::Taken));
    // The end of that send saved it.
    let kept = std::fs::read(&file).unwrap();
    refuse_new_files(dir.path(), true);
    // "Try again" is still on screen from the first time.
    assert_eq!(u.set(false, &day, false), Ok(false));
    refuse_new_files(dir.path(), false);
    assert_eq!(std::fs::read(&file).unwrap(), kept);
    let v = open(dir.path(), true, "0.1.36").view();
    assert_eq!((v.on, v.ask), (false, false));
}

#[cfg(target_os = "macos")]
#[test]
fn off_after_a_file_that_could_not_be_read_is_not_called_saved_while_the_file_says_on() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let day = now(T, "2027-03-01");
    drop(sharing(dir.path(), &day));
    let file = dir.path().join(FILE);
    let mode = |m| std::fs::set_permissions(&file, std::fs::Permissions::from_mode(m)).unwrap();
    mode(0o200);
    refuse_new_files(dir.path(), true);
    let u = open(dir.path(), true, "0.1.36");
    assert!(!u.view().on, "what can't be read counts as off");
    assert_eq!(u.set(false, &day, false), Ok(false));
    refuse_new_files(dir.path(), false);
    mode(0o600);
    let v = open(dir.path(), true, "0.1.36").view();
    assert_eq!((v.on, v.ask), (false, false));
}

#[cfg(target_os = "macos")]
#[test]
fn an_emptied_file_is_kept_when_off_is_pressed_again_and_cannot_be_saved() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let day = now(T, "2027-03-01");
    let file = dir.path().join(FILE);
    std::fs::write(&file, "").unwrap();
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o444)).unwrap();
    refuse_new_files(dir.path(), true);
    let u = open(dir.path(), true, "0.1.36");
    assert_eq!(u.set(false, &day, false), Ok(false));
    refuse_new_files(dir.path(), false);
    let v = open(dir.path(), true, "0.1.36").view();
    assert_eq!((v.on, v.ask), (false, false));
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
    assert_eq!(
        u.saved().waiting[0].what,
        What::FirstCounted { why: Why::Reset }
    );
    assert_eq!(send(&u, &day).unwrap(), ["app_first_counted"]);
}

#[test]
fn an_on_that_fails_too_leaves_the_off_before_it_still_to_be_saved() {
    let dir = tempfile::tempdir().unwrap();
    let day = now(T, "2027-03-01");
    let u = open(dir.path(), true, "0.1.36");
    u.set(true, &day, false).unwrap();
    let file = dir.path().join(FILE);
    let kept = std::fs::read(&file).unwrap();
    std::fs::remove_file(&file).unwrap();
    std::fs::create_dir(&file).unwrap();
    u.set(false, &day, false).unwrap_err();
    u.set(true, &day, false).unwrap_err();
    std::fs::remove_dir(&file).unwrap();
    std::fs::write(&file, &kept).unwrap();
    assert!(open(dir.path(), true, "0.1.36").view().on, "on in the file");
    assert_eq!(send(&u, &day), None);
    assert!(!open(dir.path(), true, "0.1.36").view().on);
}

#[test]
fn turned_off_while_the_record_is_written_the_batch_does_not_go() {
    let dir = tempfile::tempdir().unwrap();
    let u = open(dir.path(), false, "0.1.36");
    let day = now(T, "2027-03-01");
    u.set(true, &day, false).unwrap();
    let looks = std::cell::Cell::new(0);
    let stopped = || {
        looks.set(looks.get() + 1);
        if looks.get() == 2 {
            u.set(false, &day, false).unwrap();
        }
        false
    };
    let sent = u.send_once(&day, &stopped, &|_| panic!("sent after Turn off"));
    assert_eq!((sent, looks.get()), (None, 2));
}

#[test]
fn turned_off_while_a_batch_is_on_its_way_nothing_comes_back() {
    let dir = tempfile::tempdir().unwrap();
    let u = open(dir.path(), false, "0.1.36");
    let day = now(T, "2027-03-01");
    u.set(true, &day, false).unwrap();
    u.send_once(&day, &|| false, &|_| {
        u.set(false, &day, false).unwrap();
        Sent::Failed("no answer from yoke.is".into())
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
        ["app_first_counted", "app_launched"],
        "a launch that wasn't saved is counted once it can be"
    );
}

#[test]
fn a_day_an_older_version_kept_is_still_sent_without_what_it_did_not_know() {
    let dir = tempfile::tempdir().unwrap();
    let u = open(dir.path(), false, "0.1.36");
    let day = now(T, "2027-03-01");
    u.set(true, &day, false).unwrap();
    u.used(setup(), &day, false);
    let file = dir.path().join(FILE);
    let mut kept: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    let of_day = &mut kept["days"]["2027-03-01"];
    assert_eq!(of_day["hours"], json!([9]));
    of_day.as_object_mut().unwrap().remove("hours");
    of_day["setup"].as_object_mut().unwrap().remove("voice");
    std::fs::write(&file, kept.to_string()).unwrap();
    let u = open(dir.path(), false, "0.1.36");
    u.count(Feature::Chat, &now(T + 86_400, "2027-03-02"), false);
    let s = u.saved().clone();
    let days: Vec<Value> = (s.waiting.iter().map(event))
        .filter(|e| e["event"] == "app_day")
        .collect();
    assert_eq!(
        days,
        [
            json!({"event": "app_day", "at": "2027-03-01T12:00:00Z", "projects": "2-5",
            "agents": "6-20", "people": "1", "agent_kinds": ["claude", "codex"],
            "signed_in": true, "ai": false})
        ]
    );
}

#[test]
fn hours_and_failures_kept_through_a_restart_are_only_ones_there_can_be() {
    let dir = tempfile::tempdir().unwrap();
    let u = open(dir.path(), false, "0.1.36");
    let day = now(T, "2027-03-01");
    u.set(true, &day, false).unwrap();
    u.used(setup(), &day, false);
    u.problem(Problem::SignInFailed, &day, false);
    let file = dir.path().join(FILE);
    let mut kept: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    let of_day = &mut kept["days"]["2027-03-01"];
    of_day["hours"] = json!([9, 23, 24, "Dana"]);
    of_day["problems"] = json!(["sign_in_failed", "couldn't open /Users/dana"]);
    std::fs::write(&file, kept.to_string()).unwrap();
    let u = open(dir.path(), false, "0.1.36");
    let s = u.saved().clone();
    let day = &s.days["2027-03-01"];
    assert_eq!(day.hours, BTreeSet::from([9, 23]));
    assert_eq!(day.problems, BTreeSet::from([Problem::SignInFailed]));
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
        u.saved().waiting[0].what,
        What::FirstCounted { why: Why::Updated }
    );
    assert_eq!(
        send(&u, &day).unwrap(),
        ["app_first_counted", "app_launched"]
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
    assert_eq!(send(&u, &day).unwrap(), ["app_updated", "app_launched"]);
    let u = open(dir.path(), false, "0.1.37");
    u.launch(&day, false);
    assert_eq!(send(&u, &day).unwrap(), ["app_launched"]);
    // First opened while everything is stopped: told once it isn't.
    let u = open(dir.path(), false, "0.1.38");
    u.launch(&day, true);
    assert_eq!(send(&u, &day), None);
    u.count(Feature::Chat, &day, false);
    assert_eq!(send(&u, &day).unwrap(), ["app_updated", "app_launched"]);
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
    let failed = |_: &Value| Sent::Failed("yoke.is answered 503".into());
    u.send_once(&day, &|| false, &failed);
    u.send_once(&day, &|| false, &failed);
    assert_eq!(send(&u, &day).unwrap(), ["app_installed", "app_launched"]);
    assert_eq!(send(&u, &day), None, "taken once, so it doesn't go again");
    let lines: Vec<Value> = std::fs::read_to_string(&log)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let taken: Vec<_> = lines.iter().filter_map(|l| l["taken"].as_bool()).collect();
    assert_eq!(taken, [false, false, true]);
    // Each event is written out once, however often it is tried.
    let events = |i: usize| lines[i]["batch"]["events"].as_array().unwrap().len();
    assert_eq!([events(0), events(2), events(4)], [2, 0, 0]);
    assert_eq!(lines[0]["batch"]["events"][0]["event"], "app_installed");
    assert_eq!(
        [&lines[0]["sent_again"], &lines[4]["sent_again"]],
        [&Value::Null, &json!(2)]
    );
    assert!(u.view().sent);
    u.count(Feature::Chat, &day, false);
    assert_eq!(send(&u, &now(T + 9 * 86_400, "2027-03-10")), None);
}

#[test]
fn a_day_goes_with_the_version_it_was_counted_on() {
    let dir = tempfile::tempdir().unwrap();
    let u = open(dir.path(), false, "0.1.36");
    let day = now(T, "2027-03-01");
    u.set(true, &day, false).unwrap();
    u.count(Feature::Board, &day, false);
    send(&u, &day);
    let later = now(T + 86_400, "2027-03-02");
    let u = open(dir.path(), false, "0.1.37");
    u.launch(&later, false);
    let batches = RefCell::new(Vec::new());
    while let Some(Sent::Taken) = u.send_once(&later, &|| false, &|b| {
        let events = b["events"].as_array().unwrap();
        let names: Vec<_> = events.iter().map(|e| e["event"].clone()).collect();
        batches.borrow_mut().push(json!([b["app"], names]));
        Sent::Taken
    }) {}
    let mut batches = batches.into_inner();
    batches.sort_by_key(|b| b.to_string());
    assert_eq!(
        json!(batches),
        json!([
            ["0.1.36", ["app_feature_used"]],
            ["0.1.37", ["app_updated", "app_launched"]]
        ])
    );
}

#[test]
fn a_stop_holds_a_send() {
    let dir = tempfile::tempdir().unwrap();
    let u = open(dir.path(), false, "0.1.36");
    let day = now(T, "2027-03-01");
    u.set(true, &day, false).unwrap();
    let sent = u.send_once(&day, &|| true, &|_| panic!("sent while stopped"));
    assert_eq!(sent, None);
    // One that comes while the record is written holds it too, and nothing is recorded as sent.
    let asked = std::cell::Cell::new(0);
    let stop = || asked.replace(asked.get() + 1) > 0;
    let sent = u.send_once(&day, &stop, &|_| panic!("sent while stopped"));
    assert_eq!((sent, u.view().sent), (None, false));
}

#[test]
fn a_refused_batch_is_dropped() {
    let dir = tempfile::tempdir().unwrap();
    let u = open(dir.path(), false, "0.1.36");
    let day = now(T, "2027-03-01");
    u.set(true, &day, false).unwrap();
    let sent = u.send_once(&day, &|| false, &|_| Sent::Refused);
    assert_eq!((sent, send(&u, &day)), (Some(Sent::Refused), None));
}

#[test]
fn a_batch_stays_within_what_yoke_is_takes() {
    let dir = tempfile::tempdir().unwrap();
    let u = open(dir.path(), false, "0.1.36");
    let day = now(T, "2027-03-01");
    u.set(true, &day, false).unwrap();
    {
        let mut s = u.saved();
        s.waiting.clear();
        // Counted while the Mac's clock was a month ahead.
        u.add(&mut s, T + 30 * 86_400, What::Launched);
        let long = What::Day {
            setup: setup(),
            hours: Some(24),
        };
        (0..450).for_each(|_| u.add(&mut s, T, long.clone()));
        let chat = BTreeMap::from([(Feature::Chat, 2_000_000)]);
        let over = Day {
            version: None,
            setup: None,
            hours: BTreeSet::new(),
            problems: BTreeSet::new(),
            features: chat,
        };
        s.days.insert("2027-02-28".into(), over);
    }
    let sizes = RefCell::new(Vec::new());
    while let Some(Sent::Taken) = u.send_once(&day, &|| false, &|b| {
        assert!(b.to_string().len() < 64 * 1024);
        let events = b["events"].as_array().unwrap();
        sizes.borrow_mut().push(events.len());
        for e in events {
            assert_ne!(e["event"], "app_launched");
            assert!(e["count"].is_null() || e["count"] == 100_000);
        }
        Sent::Taken
    }) {}
    assert_eq!(sizes.into_inner(), [200, 200, 51]);
}

#[test]
fn only_the_installed_apps_folder_and_an_encrypted_address_count() {
    assert_eq!(https(Some(" https://a.test\n")), Some("https://a.test"));
    for none in [Some("http://a.test"), Some("https://"), Some(""), None] {
        assert_eq!(https(none), None);
    }
    let home = tempfile::tempdir().unwrap();
    let support = home.path().join("Library/Application Support");
    let shares = |dir: &Path| {
        let u = Usage::open_to(dir, home.path(), URL, "0.1.36");
        u.view().available
    };
    assert!(shares(&support.join("is.yoke.app")));
    assert!(!shares(&support.join("is.yoke.app.dev")));
    assert!(!shares(&home.path().join("mine")));
}

#[test]
fn small_readers() {
    assert_eq!(main_version("macos 26.1 aarch64"), 26);
    assert_eq!(main_version("macos"), 0);
    assert_eq!(main_version("macos aarch64"), 0);
    assert_eq!(main_version("macos x86_64"), 0);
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
    for no in [
        "5F0C1B7E-3A52-4C1D-9E0B-2D6F8A714C90",
        "5f0c1b7e-3a52-1c1d-9e0b-2d6f8a714c90",
        "",
    ] {
        assert!(!is_id(no), "{no}");
    }
    assert!(is_id(&random_id().unwrap()));
    assert!(Version::try_from("0.1.10000".to_string()).is_err());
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
            while !String::from_utf8_lossy(&got).contains("{\"events\":[]}") {
                let n = s.read(&mut buf).unwrap();
                got.extend_from_slice(&buf[..n]);
            }
            write!(s, "HTTP/1.1 {status}\r\nContent-Length: 0\r\n\r\n").unwrap();
        });
        let sent = post(&url, &json!({"events": []}));
        t.join().unwrap();
        (sent, url)
    };
    let (sent, gone) = answer("202 Accepted");
    assert_eq!(sent, Sent::Taken);
    assert_eq!(answer("400 Bad Request").0, Sent::Refused);
    let failed = |why: &str| Sent::Failed(format!("yoke.is answered {why}"));
    assert_eq!(answer("503 Unavailable").0, failed("503"));
    assert_eq!(answer("429 Too Many").0, failed("429"));
    // A hotel's sign-in page isn't yoke.is.
    assert_eq!(answer("200 OK").0, failed("200"));
    assert_eq!(answer("302 Found\r\nLocation: /in").0, failed("302"));
    assert_eq!(post(&gone, &json!({"events": []})), Sent::Unreachable);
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
        ["app_installed", "app_launched", "app_feature_used"]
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
        assert_eq!(&kept["batch"], body, "on disk before it goes");
        Sent::Unreachable
    });
    assert!(!u.view().sent, "what never left is not kept as sent");
    assert_eq!(send(&u, &day).unwrap(), ["app_installed", "app_launched"]);
}
