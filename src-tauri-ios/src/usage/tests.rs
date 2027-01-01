use super::*;
use crate::store::fake::Memory;
use std::cell::RefCell;

const URL: &str = "https://events.test/app";
/// 2026-12-28, 10:20 UTC.
const AT: i64 = 1_798_453_200;
const DAY: i64 = 86_400;

fn dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("yoke-usage-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

/// `days` after 28 December 2026, up to the 31st.
fn on_day(days: i64) -> Now {
    Now {
        at: AT + days * DAY,
        day: format!("2026-12-{}", 28 + days),
    }
}

/// A launch of the app on the phone whose Keychain is `mark`.
fn launch(dir: &Path, first: bool, mark: &Arc<Memory>) -> Usage {
    let mark: Arc<dyn Secret> = Arc::clone(mark) as _;
    Usage::open(Some(dir), first, Some(URL), "0.1.0", 26, mark)
}

/// Usage that is shared, with a day open, for other modules' tests.
pub fn sharing(name: &str) -> (Usage, Now) {
    let usage = launch(&dir(name), true, &Arc::default());
    usage.set(true, &on_day(0)).unwrap();
    usage.opened(None, None, &on_day(0));
    (usage, on_day(0))
}

/// What was counted today.
pub fn counted(usage: &Usage) -> Value {
    json!(usage.saved().days["2026-12-28"].features)
}

fn send(usage: &Usage, now: &Now, answer: Sent) -> Option<Value> {
    let got = RefCell::new(None);
    usage.send_once(now, &|body| {
        *got.borrow_mut() = Some(body.clone());
        answer.clone()
    });
    got.into_inner()
}

fn names(body: &Option<Value>) -> Vec<String> {
    let events = body.as_ref().map(|b| b["events"].as_array().unwrap());
    (events.into_iter().flatten())
        .map(|e| {
            let more = ["why", "feature"].iter().find_map(|k| e[*k].as_str());
            [e["event"].as_str(), more]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(" ")
        })
        .collect()
}

#[test]
fn a_batch_is_exactly_this() {
    let (usage, _) = sharing("exact");
    usage.opened(Some(false), Some(true), &on_day(0));
    usage.count(OnPage::Projects.into(), &on_day(0));
    usage.count(OnPage::Projects.into(), &on_day(0));
    usage.count(OnPage::VoiceUsed.into(), &on_day(0));
    usage.count(Feature::MessageSent, &on_day(0));
    usage.count(Feature::MessageSent, &on_day(0));
    usage.count(Feature::Paired, &on_day(0));
    let mut body = send(&usage, &on_day(1), Sent::Taken).unwrap();
    let id = body["id"].take();
    assert!(is_id(id.as_str().unwrap()), "{id}");
    let chip = body["chip"].take();
    assert!(chip == "arm64" || chip == "x86_64", "{chip}");
    assert_eq!(
        body,
        json!({
            "v": 1, "source": "ios", "id": null, "app": "0.1.0", "os": "26", "chip": null,
            "events": [
                {"event": "app_installed", "at": "2026-12-28T10:00:00Z"},
                {"event": "app_launched", "at": "2026-12-28T10:00:00Z"},
                {"event": "app_day", "at": "2026-12-28T12:00:00Z", "paired": true, "signed_in": true},
                {"event": "app_feature_used", "at": "2026-12-28T12:00:00Z", "feature": "projects", "count": 2},
                {"event": "app_feature_used", "at": "2026-12-28T12:00:00Z", "feature": "paired", "count": 1},
                {"event": "app_feature_used", "at": "2026-12-28T12:00:00Z", "feature": "message_sent", "count": 2},
                {"event": "app_feature_used", "at": "2026-12-28T12:00:00Z", "feature": "voice_used", "count": 1},
            ],
        })
    );
    assert_eq!(send(&usage, &on_day(1), Sent::Taken), None, "sent once");
}

#[test]
fn every_word_is_one_yoke_is_takes_from_the_iphone() {
    use Feature::*;
    // Copied from `FEATURES.ios` in yoke-is/yoke-website's src/app-events.js.
    let all = [
        Projects,
        Waiting,
        Settings,
        Paired,
        Unpaired,
        SignedIn,
        SignedOut,
        StopUsed,
        MessageSent,
        VoiceUsed,
    ];
    assert_eq!(
        json!(all),
        json!([
            "projects",
            "waiting",
            "settings",
            "paired",
            "unpaired",
            "signed_in",
            "signed_out",
            "stop_used",
            "message_sent",
            "voice_used"
        ])
    );
}

#[test]
fn the_page_can_name_only_what_the_core_cant_see() {
    let names = |v: Value| serde_json::from_value::<OnPage>(v).is_ok();
    for ok in ["projects", "waiting", "settings", "voice_used"] {
        assert!(names(json!(ok)), "{ok}");
    }
    for not in ["message_sent", "stop_used", "signed_in", "paired", "zqxv"] {
        assert!(!names(json!(not)), "{not}");
    }
}

#[test]
fn nothing_is_counted_before_the_note_and_nothing_sent_before_it_could_be_read() {
    let d = dir("note");
    let mark = Arc::default();
    let usage = launch(&d, true, &mark);
    assert_eq!(
        json!(usage.view()),
        json!({"available": true, "on": true, "ask": true, "sent": false, "unsaved": false})
    );
    usage.opened(Some(false), None, &on_day(0));
    usage.count(Feature::Settings, &on_day(0));
    assert!(usage.saved().days.is_empty() && usage.saved().id.is_none());
    assert!(!usage.noted(1, &on_day(0)));
    usage.count(Feature::Settings, &on_day(0));
    assert_eq!(counted(&usage), json!({"settings": 1}));
    assert_eq!(send(&usage, &on_day(0), Sent::Taken), None);
    // Closed without an answer: the next launch asks again, and still counts this as an install.
    let usage = launch(&d, false, &mark);
    usage.count(Feature::Settings, &on_day(0));
    assert_eq!(counted(&usage), json!({"settings": 1}));
    assert_eq!(send(&usage, &on_day(0), Sent::Taken), None);
    // Each run adds to the time the note was in sight, until it makes ten minutes.
    assert!(!usage.noted(300, &on_day(0)));
    let usage = launch(&d, false, &mark);
    assert!(!usage.noted(298, &on_day(0)));
    assert_eq!(send(&usage, &on_day(0), Sent::Taken), None, "at 599 s");
    assert!(usage.noted(1, &on_day(0)));
    assert_eq!(
        names(&send(&usage, &on_day(0), Sent::Taken)),
        [
            "app_installed",
            "app_launched",
            "app_launched",
            "app_launched"
        ]
    );
    // It was long enough for good, but a run still counts nothing before the note is up.
    let usage = launch(&d, false, &mark);
    usage.opened(None, None, &on_day(0));
    assert_eq!(send(&usage, &on_day(0), Sent::Taken), None);
    assert!(usage.noted(1, &on_day(0)));
    assert_eq!(
        names(&send(&usage, &on_day(0), Sent::Taken)),
        ["app_launched"]
    );
}

#[test]
fn the_time_the_note_was_read_stays_on_its_phone() {
    let d = dir("note-backup");
    let usage = launch(&d, true, &Arc::default());
    assert!(usage.noted(600, &on_day(0)));
    let restored = launch(&d, false, &Arc::default());
    assert!(restored.view().ask);
    assert!(!restored.noted(1, &on_day(0)));
    restored.opened(None, None, &on_day(0));
    assert_eq!(send(&restored, &on_day(1), Sent::Taken), None);
    assert!(restored.noted(599, &on_day(1)));
    assert!(send(&restored, &on_day(1), Sent::Taken).is_some());
}

/// Turn off, with a folder where the new file goes, so it can't be written; then as it was.
fn off_unsaved(usage: &Usage, d: &Path, now: &Now) -> String {
    std::fs::create_dir(d.join("usage.json.new")).unwrap();
    let why = usage.set(false, now).unwrap_err();
    std::fs::remove_dir(d.join("usage.json.new")).unwrap();
    why
}

#[test]
fn an_off_that_couldnt_be_saved_is_still_off_after_a_restart() {
    for choice in [None, Some(true)] {
        let d = dir("off-restart");
        let mark = Arc::default();
        let usage = launch(&d, true, &mark);
        assert!(usage.noted(600, &on_day(0)));
        if let Some(on) = choice {
            usage.set(on, &on_day(0)).unwrap();
        }
        let why = off_unsaved(&usage, &d, &on_day(0));
        assert!(why.starts_with("Sharing is off"), "{why}");
        // iOS ends the app before anything could save it, twice.
        for _ in 0..2 {
            let usage = launch(&d, false, &mark);
            usage.opened(None, None, &on_day(0));
            assert_eq!(send(&usage, &on_day(1), Sent::Taken), None);
            assert!(!usage.view().on && !usage.view().ask);
        }
        let usage = launch(&d, false, &mark);
        usage.set(true, &on_day(1)).unwrap();
        let body = send(&launch(&d, false, &mark), &on_day(1), Sent::Taken);
        assert_eq!(
            names(&body)[0],
            "app_first_counted reset",
            "on again stays on"
        );
    }
}

#[test]
fn an_off_the_keychain_cant_keep_either_asks_again_with_the_whole_time_ahead() {
    let d = dir("note-unsaved");
    let keychain = Arc::new(Locked::default());
    let open = |first| {
        let mark: Arc<dyn Secret> = Arc::clone(&keychain) as _;
        Usage::open(Some(&d), first, Some(URL), "0.1.0", 26, mark)
    };
    keychain.1.store(true, SeqCst);
    let usage = open(true);
    usage.set(true, &on_day(0)).unwrap();
    assert!(usage.noted(600, &on_day(0)));
    let first = usage.saved().id.clone().unwrap();
    keychain.1.store(false, SeqCst);
    assert!(off_unsaved(&usage, &d, &on_day(0)).starts_with("Off until"));
    keychain.1.store(true, SeqCst);
    // Closed before it could be saved.
    let usage = open(false);
    assert!(usage.view().ask);
    assert!(!usage.noted(1, &on_day(0)));
    usage.opened(None, None, &on_day(0));
    assert_eq!(send(&usage, &on_day(1), Sent::Taken), None);
    assert!(usage.noted(599, &on_day(1)));
    let body = send(&usage, &on_day(1), Sent::Taken).unwrap();
    assert_ne!(body["id"], json!(first));
}

#[test]
fn an_off_kept_by_the_keychain_is_forgotten_with_the_app() {
    let mark = Arc::default();
    let d = dir("off-deleted");
    let usage = launch(&d, true, &mark);
    off_unsaved(&usage, &d, &on_day(0));
    // Deleted and installed again: its files are gone, its Keychain isn't.
    let d = dir("off-reinstalled");
    assert!(launch(&d, true, &mark).view().ask);
    // Closed before the note was answered.
    assert!(launch(&d, false, &mark).view().ask);
}

#[test]
fn on_again_with_the_keychain_locked_isnt_undone_by_an_off_saved_since() {
    let d = dir("off-then-on");
    let keychain = Arc::new(Locked::default());
    let open = |first| {
        let mark: Arc<dyn Secret> = Arc::clone(&keychain) as _;
        Usage::open(Some(&d), first, Some(URL), "0.1.0", 26, mark)
    };
    for again in [false, true] {
        keychain.1.store(true, SeqCst);
        let usage = open(true);
        off_unsaved(&usage, &d, &on_day(0));
        // Saved by the next look, or by pressing Try again.
        match again {
            true => usage.set(false, &on_day(0)).unwrap(),
            false => assert!(!usage.view().unsaved),
        }
        keychain.1.store(false, SeqCst);
        usage.set(true, &on_day(0)).unwrap();
        keychain.1.store(true, SeqCst);
        assert!(open(false).view().on);
    }
}

#[test]
fn on_again_sends_at_once_also_after_a_send_that_failed() {
    let (usage, now) = sharing("on-again");
    assert!(send(&usage, &now, Sent::Failed("no answer".into())).is_some());
    usage.set(false, &now).unwrap();
    usage.set(true, &now).unwrap();
    assert!(send(&usage, &now, Sent::Taken).is_some());
}

#[test]
fn a_new_install_is_told_from_a_phone_that_had_yoke_also_when_the_note_waits() {
    for (first, said) in [
        (true, "app_installed"),
        (false, "app_first_counted updated"),
    ] {
        let d = dir(&format!("first-{first}"));
        let mark = Arc::default();
        launch(&d, first, &mark);
        // The note is only answered in a later run, which isn't the install's first.
        let usage = launch(&d, false, &mark);
        usage.set(true, &on_day(0)).unwrap();
        assert_eq!(
            names(&send(&usage, &on_day(0), Sent::Taken)),
            [said, "app_launched"]
        );
        let usage = launch(&d, false, &mark);
        usage.opened(None, None, &on_day(0));
        assert_eq!(
            names(&send(&usage, &on_day(0), Sent::Taken)),
            ["app_launched"]
        );
    }
}

#[test]
fn a_phone_set_up_from_a_backup_gets_an_id_of_its_own_and_keeps_the_choice() {
    let d = dir("backup");
    let old = Arc::default();
    let usage = launch(&d, true, &old);
    usage.set(true, &on_day(0)).unwrap();
    usage.count(Feature::Waiting, &on_day(0));
    let first = usage.saved().id.clone().unwrap();
    // The app's files came along; the Keychain mark, kept on its own phone, didn't.
    let copy = dir("backup-copy");
    std::fs::copy(d.join(FILE), copy.join(FILE)).unwrap();
    let new = Arc::default();
    let restored = launch(&copy, false, &new);
    assert!(restored.view().on && !restored.view().ask);
    let body = send(&restored, &on_day(1), Sent::Taken);
    assert_eq!(names(&body), ["app_first_counted reset", "app_launched"]);
    let second = body.unwrap()["id"].as_str().unwrap().to_string();
    assert_ne!(first, second);
    // Both keep theirs from then on, and only the old phone sends what it counted.
    let again = send(&launch(&copy, false, &new), &on_day(2), Sent::Taken).unwrap();
    assert_eq!(again["id"], json!(second));
    let body = send(&launch(&d, false, &old), &on_day(1), Sent::Taken);
    assert!(names(&body).contains(&"app_feature_used waiting".into()));
    assert_eq!(body.unwrap()["id"], json!(first));
}

#[test]
fn a_backup_of_a_phone_that_turned_sharing_off_stays_off() {
    let d = dir("backup-off");
    let usage = launch(&d, true, &Arc::default());
    usage.set(true, &on_day(0)).unwrap();
    usage.set(false, &on_day(0)).unwrap();
    let restored = launch(&d, false, &Arc::default());
    restored.opened(None, None, &on_day(0));
    assert!(!restored.view().on && !restored.view().ask);
    assert_eq!(send(&restored, &on_day(1), Sent::Taken), None);
    assert!(restored.saved().id.is_none());
}

/// A Keychain that can't be read or written until it is unlocked.
#[derive(Default)]
struct Locked(Memory, AtomicBool);

impl Secret for Locked {
    fn get(&self) -> Result<Option<Vec<u8>>, String> {
        match self.1.load(SeqCst) {
            true => self.0.get(),
            false => Err("locked".into()),
        }
    }
    fn set(&self, value: &[u8]) -> Result<(), String> {
        match self.1.load(SeqCst) {
            true => self.0.set(value),
            false => Err("locked".into()),
        }
    }
    fn delete(&self) -> Result<(), String> {
        match self.1.load(SeqCst) {
            true => self.0.delete(),
            false => Err("locked".into()),
        }
    }
}

#[test]
fn a_locked_keychain_counts_nothing_until_it_can_say_which_phone_this_is() {
    let keychain = Arc::new(Locked::default());
    let mark: Arc<dyn Secret> = Arc::clone(&keychain) as _;
    let usage = Usage::open(Some(&dir("locked")), true, Some(URL), "0.1.0", 26, mark);
    usage.set(true, &on_day(0)).unwrap();
    usage.count(Feature::Waiting, &on_day(0));
    assert!(usage.saved().id.is_none() && usage.saved().days.is_empty());
    assert!(!usage.noted(600, &on_day(0)), "the page goes on telling");
    keychain.1.store(true, SeqCst);
    usage.count(Feature::Waiting, &on_day(0));
    assert_eq!(counted(&usage), json!({"waiting": 1}));
}

#[test]
fn turning_it_off_deletes_the_id_and_what_waits_and_on_again_is_a_new_one() {
    let d = dir("off");
    let mark = Arc::default();
    let usage = launch(&d, true, &mark);
    usage.set(true, &on_day(0)).unwrap();
    usage.count(Feature::Waiting, &on_day(0));
    let first = usage.saved().id.clone().unwrap();
    usage.set(false, &on_day(0)).unwrap();
    usage.count(Feature::Waiting, &on_day(0));
    assert!(!std::fs::read_to_string(d.join(FILE))
        .unwrap()
        .contains(&first));
    // Also after a restart.
    let usage = launch(&d, false, &mark);
    usage.opened(None, None, &on_day(1));
    assert!(!usage.view().on && !usage.view().ask);
    assert_eq!(send(&usage, &on_day(1), Sent::Taken), None);
    usage.set(true, &on_day(1)).unwrap();
    let body = send(&usage, &on_day(1), Sent::Taken);
    assert_eq!(names(&body), ["app_first_counted reset", "app_launched"]);
    assert_ne!(body.unwrap()["id"], json!(first));
}

#[test]
fn an_off_that_cant_be_saved_holds_and_is_saved_later() {
    let d = dir("unsaved");
    let usage = launch(&d, true, &Arc::default());
    usage.set(true, &on_day(0)).unwrap();
    // A folder where the new file goes, so it can't be written.
    std::fs::create_dir(d.join("usage.json.new")).unwrap();
    assert!(usage
        .set(false, &on_day(0))
        .unwrap_err()
        .starts_with("Sharing is off"));
    assert!(!usage.view().on && usage.view().unsaved);
    assert!(usage.set(true, &on_day(0)).is_err());
    assert!(!usage.view().on, "an on that failed leaves the off");
    std::fs::remove_dir(d.join("usage.json.new")).unwrap();
    // The page asks for this each time the app comes back.
    assert!(!usage.view().unsaved);
    assert!(!launch(&d, false, &Arc::default()).view().on);
}

#[test]
fn on_again_after_an_off_that_couldnt_be_saved_keeps_its_new_id_after_a_restart() {
    let d = dir("unsaved-on");
    let mark = Arc::default();
    let usage = launch(&d, true, &mark);
    usage.set(true, &on_day(0)).unwrap();
    std::fs::create_dir(d.join("usage.json.new")).unwrap();
    assert!(usage.set(false, &on_day(0)).is_err());
    std::fs::remove_dir(d.join("usage.json.new")).unwrap();
    usage.set(true, &on_day(0)).unwrap();
    let id = usage.saved().id.clone().unwrap();
    let usage = launch(&d, false, &mark);
    usage.opened(None, None, &on_day(0));
    assert_eq!(usage.saved().id, Some(id));
}

#[test]
fn a_day_goes_once_it_is_over_and_the_app_is_opened_again() {
    let (usage, _) = sharing("day");
    usage.count(Feature::Waiting, &on_day(0));
    assert_eq!(
        names(&send(&usage, &on_day(0), Sent::Taken)),
        ["app_installed", "app_launched"]
    );
    // Open in the background since, so coming back is no launch, but it is a day of its own.
    usage.opened(Some(true), None, &on_day(2));
    assert_eq!(
        names(&send(&usage, &on_day(2), Sent::Taken)),
        ["app_day", "app_feature_used waiting"]
    );
    let body = send(&usage, &on_day(3), Sent::Taken).unwrap();
    assert_eq!(
        body["events"],
        json!([{"event": "app_day", "at": "2026-12-30T12:00:00Z", "paired": true}]),
        "signed_in is left out when it couldn't be told"
    );
}

#[test]
fn what_couldnt_be_told_keeps_what_an_earlier_look_found() {
    let (usage, now) = sharing("setup");
    usage.opened(Some(true), Some(true), &now);
    usage.opened(None, None, &now);
    let day = |u: &Usage| {
        let s = u.saved();
        (s.days[&now.day].paired, s.days[&now.day].signed_in)
    };
    assert_eq!(day(&usage), (Some(true), Some(true)));
    usage.count(Feature::Unpaired, &now);
    usage.count(Feature::SignedOut, &now);
    assert_eq!(day(&usage), (Some(false), Some(false)));
}

#[test]
fn a_batch_not_taken_waits_an_hour_and_a_week_at_most() {
    let (usage, now) = sharing("retry");
    let first = send(&usage, &now, Sent::Failed("no answer".into())).unwrap();
    let later = |s: i64| Now {
        at: now.at + s,
        ..now.clone()
    };
    assert_eq!(send(&usage, &later(RETRY - 1), Sent::Taken), None);
    assert_eq!(send(&usage, &later(RETRY), Sent::Taken), Some(first));
    // The record has the events once, and each try's end.
    let lines = usage.sent().unwrap().lines;
    let of = |k: &str| -> Vec<Value> {
        (lines.iter().rev())
            .filter_map(|l| serde_json::from_str::<Value>(l).unwrap().get(k).cloned())
            .collect()
    };
    assert_eq!(of("taken"), [json!(false), json!(true)]);
    assert_eq!(of("sent_again"), [json!(2)]);
    assert_eq!(of("batch")[1]["events"], json!([]));

    let (usage, now) = sharing("old");
    let week = Now {
        at: now.at + KEEP + 7200,
        day: "2027-01-05".into(),
    };
    assert_eq!(send(&usage, &week, Sent::Taken), None);
}

#[test]
fn offline_leaves_no_trace_and_a_refused_batch_is_dropped() {
    let (usage, now) = sharing("offline");
    assert!(send(&usage, &now, Sent::Unreachable).is_some());
    assert!(!usage.view().sent);
    assert_eq!(usage.sent().unwrap().lines, Vec::<String>::new());
    assert!(send(&usage, &now, Sent::Refused).is_some());
    assert!(usage.view().sent);
    assert_eq!(send(&usage, &now, Sent::Taken), None);
}

#[test]
fn off_while_a_batch_is_on_its_way_brings_nothing_back() {
    for answer in [Sent::Taken, Sent::Failed("no answer".into())] {
        let (usage, now) = sharing("race");
        usage.send_once(&now, &|_| {
            usage.set(false, &now).unwrap();
            answer.clone()
        });
        let s = usage.saved();
        assert!(s.id.is_none() && s.waiting.is_empty() && s.days.is_empty());
        assert_eq!(s.choice, Some(false));
    }
}

#[test]
fn the_record_shows_the_newest_lines_and_says_when_there_are_more() {
    let (usage, _) = sharing("record");
    let lines: Vec<String> = (1..=SHOWN + 1).map(|n| format!("line {n}")).collect();
    std::fs::write(usage.dir.join(SENT), lines.join("\n") + "\n").unwrap();
    let shown = usage.sent().unwrap();
    assert_eq!((shown.lines.len(), shown.more), (200, true));
    assert_eq!(
        (&*shown.lines[0], &*shown.lines[199]),
        ("line 201", "line 2")
    );
}

#[test]
fn a_build_with_no_address_or_version_or_folder_shares_nothing() {
    let d = dir("none");
    let mark = || Arc::new(Memory::default()) as Arc<dyn Secret>;
    for usage in [
        Usage::open(Some(&d), true, None, "0.1.0", 26, mark()),
        Usage::open(Some(&d), true, Some(URL), "0.1.0-beta", 26, mark()),
        Usage::open(Some(&d), true, Some(URL), "0.1.0", 0, mark()),
        Usage::open(None, true, Some(URL), "0.1.0", 26, mark()),
    ] {
        usage.noted(600, &on_day(0));
        usage.count(Feature::Waiting, &on_day(0));
        assert!(usage.set(true, &on_day(0)).is_err());
        assert_eq!(
            json!(usage.view()),
            json!({"available": false, "on": false, "ask": false, "sent": false, "unsaved": false})
        );
        assert_eq!(send(&usage, &on_day(1), Sent::Taken), None);
    }
    assert_eq!(std::fs::read_dir(&d).unwrap().count(), 0, "nothing written");
    assert_eq!(events_url(), None, "a debug build");
}

#[test]
fn a_file_another_version_wrote_costs_no_choice_and_carries_no_words_out() {
    let d = dir("file");
    let phone = "00000000-0000-4000-8000-000000000000";
    let mark = Arc::new(Memory::default());
    mark.set(phone.as_bytes()).unwrap();
    let wait = |more: Value| {
        let mut w = json!({"uuid": phone, "at": AT, "version": "0.1.0"});
        w.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        w
    };
    let file = json!({
        "choice": true, "phone": phone, "id": "zqxv", "reset": true,
        "days": {"2026-12-28": {"version": "0.1.0", "features": {"waiting": 1, "zqxv": 2}},
                 "2026-12-27": {"version": "zqxv", "features": {}}},
        "waiting": [wait(json!({"event": "zqxv"})), wait(json!({"event": "app_launched", "version": "zqxv"})),
                    wait(json!({"event": "app_launched", "uuid": "zqxv"}))],
    });
    std::fs::write(d.join(FILE), file.to_string()).unwrap();
    let usage = launch(&d, false, &mark);
    let body = send(&usage, &on_day(1), Sent::Taken);
    assert!(!body.as_ref().unwrap().to_string().contains("zqxv"));
    assert!(names(&body).contains(&"app_feature_used waiting".into()));
    for unreadable in ["", "[]", "{\"choice\": \"yes\"}"] {
        std::fs::write(d.join(FILE), unreadable).unwrap();
        assert!(!launch(&d, false, &mark).view().on, "{unreadable:?} is off");
    }
}

#[test]
fn only_yoke_is_saying_so_means_a_batch_was_taken() {
    for (status, ended) in [
        (202, Sent::Taken),
        (400, Sent::Refused),
        (200, Sent::Failed("yoke.is answered 200".into())),
        (302, Sent::Failed("yoke.is answered 302".into())),
        (503, Sent::Failed("yoke.is answered 503".into())),
    ] {
        let (base, server) = crate::push::tests::fake(1, move |_, _| (status, "{}".into()));
        assert_eq!(post(&base, &json!({"v": 1})), ended);
        assert_eq!(server.join().unwrap()[0].2, json!({"v": 1}));
    }
    assert_eq!(post("http://127.0.0.1:1", &json!({})), Sent::Unreachable);
}

#[test]
fn times_and_versions_are_as_yoke_is_reads_them() {
    assert_eq!(utc(AT), "2026-12-28T10:20:00Z");
    assert_eq!(utc(noon("2028-02-29").unwrap()), "2028-02-29T12:00:00Z");
    assert_eq!(noon("2026-13-01"), None);
    assert_eq!(noon("zqxv"), None);
    let day = today();
    assert_eq!((day.len(), &day[4..5], &day[7..8]), (10, "-", "-"));
    assert!(is_version("0.1.0") && is_version("1.20.300"));
    for bad in ["0.1", "0.1.0.1", "0.1.0-beta", "0..1", "1.2.30000", "a.b.c"] {
        assert!(!is_version(bad), "{bad}");
    }
    assert!(is_id(&random_id().unwrap()));
    #[cfg(target_os = "macos")]
    assert!(os_version() >= 14, "{}", os_version());
}
