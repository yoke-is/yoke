//! The lead's move against a stand-in for Kitchen and the Claude Code it starts. The stand-in draws
//! the account dialog, takes the key and restarts the lead as Kitchen does, and holds no login.

use super::*;
use crate::bridge::tests::Rig;
use crate::store::LOCAL;
use std::cell::{Cell, RefCell};
use std::fs;

const OLD: &str = "old@zqxv.test";
const NEW: &str = "new@zqxv.test";
const DIALOG: &str = "This session belongs to another account\nIt was started as old@zqxv.test. You are signed in as new@zqxv.test.\n\n1. Exit\n2. Change login\n3. Copy to the account and continue\n";

const STAND_IN: &[Wording] = &[Wording {
    version: "9.9.9",
    lines: &[
        "This session belongs to another account",
        "It was started as {old}. You are signed in as {new}.",
        "1. Exit",
        "2. Change login",
        "3. Copy to the account and continue",
    ],
    only_here: "3. Copy to the account and continue",
    key: "3",
}];

/// Kitchen's lead, in files a test can change: `execution`, `session`, `account`, `phase`, `alive`,
/// `ready`, `screen`. `on-status` runs at each look with its number in `$n`, `before-press` as
/// Kitchen gets the key, before it compares anything, and `on-press` after the key.
const KITCHEN: &str = r#"  ls) echo '{"operations":["resume-only","start-delivery","recover-change"],"kitchens":[{"id":"i1","name":"chef","cwd":"/work/chef","running":true}]}' ;;
  start-delivery) echo '{"code":"released"}' ;;
  move|status|peek|press|recover-change)
  cd "$(dirname "$0")/lead" || exit 1
  marks() { echo "../kitchens/i1/agents/$(cat execution)/mailbox"; }
  fails() { [ "$(cat phase)" = failed ] || { echo failed > phase; echo false > ready; echo false > alive; }; }
  takes_tickets() { echo > phase; echo true > ready; echo '"other"' > account; rm -f "$(marks)/dialog"; }
  case "$1" in
    move) case " $* " in
        *" --account "*) case " $* " in *" --account $(cat registered) "*) ;; *) echo "no such account" >&2; exit 1 ;; esac ;;
      esac
      [ -e refuses-move ] && { . ./refuses-move; echo "ERR_KITCHEN lead cutover refused: the sous already has a move pending" >&2; exit 1; }
      cp account old-account; case " $* " in *" --account "*) printf '"%s"' "$(cat registered)" ;; *) echo null ;; esac > account
      echo e2 > execution; echo awaiting_session > phase; echo false > ready
      cp dialog screen; mkdir -p "$(marks)"; [ -e no-dialog ] || printf m1 > "$(marks)/dialog"
      [ -e slow-move ] && exec sleep 30
      [ -e garbled-reply ] && { echo "ERR_KITCHEN UNSUPPORTED: supervisor response uses kitchen format version 8" >&2; exit 1; } ;;
    status) n=$(($(cat looks) + 1)); echo $n > looks
      [ -e on-status ] && . ./on-status
      printf '{"agents":[{"alive":%s,"agent":{"name":"sous","role":"%s","execution":"%s","session":"%s","account":%s,"ready":%s,"cutover":%s}}]}\n' \
        "$(cat alive)" "$(cat role)" "$(cat execution)" "$(cat session)" "$(cat account)" "$(cat ready)" \
        "$([ -n "$(cat phase)" ] && printf '{"phase":"%s"}' "$(cat phase)" || echo null)" ;;
    peek) [ -e on-peek ] && . ./on-peek
      awk 'BEGIN { printf "{\"agent\":\"sous\",\"state\":\"busy\",\"lines\":[" } { printf "%s\"%s\"", (NR > 1 ? "," : ""), $0 } END { print "]}" }' screen ;;
    press) of=; mark=; for a; do case "$a" in
        --expect=*) want=${a#--expect=} ;;
        --execution=* | --dialog=*) [ -e older ] && { echo "ERR_USAGE error: unexpected argument '$a' found" >&2; exit 1; }
          case "$a" in --e*) of=${a#*=} ;; *) mark=${a#*=} ;; esac ;;
      esac; key=$a; done
      [ -e before-press ] && . ./before-press
      [ -z "$of" ] || [ "$of" = "$(cat execution)" ] || { echo "ERR_KITCHEN STALE_SESSION: nothing was pressed" >&2; exit 1; }
      [ -z "$mark" ] || [ "$mark" = "$(cat "$(marks)/dialog")" ] || { echo "ERR_KITCHEN STALE_DIALOG: nothing was pressed" >&2; exit 1; }
      grep -qxF -e "$want" screen || { echo "expected text not found" >&2; exit 1; }
      echo "$key" >> pressed; [ -e on-press ] && . ./on-press ;;
    recover-change) case " $* " in *" --check "*) if [ -e old-supervisor ]; then echo '{"code":"version_unsupported"}'; else echo '{"code":"supported"}'; fi; exit 0 ;; esac
      [ ! -e refuses-resume ] || { printf '{"code":"%s","text":"The change was not finished. kitchen open --resume finishes it."}\n' "$(cat refuses-resume)"; exit 0; }
      [ "$(cat alive)" = true ] && { echo two >> two-leads; exit 1; }
      echo e3 > execution; [ -e no-resume ] && exit 1
      cp old-account account
      echo > phase; echo true > alive; echo true > ready; echo '{"code":"resumed","attempt":"a1"}' ;;
  esac; exit 0 ;;"#;

struct Stand {
    rig: Rig,
    project: Project,
    kitchen: KitchenRef,
    stop: crate::stop::Stop,
}

impl Stand {
    fn new() -> Stand {
        let rig = Rig::new();
        rig.kitchen_cases(KITCHEN);
        fs::create_dir(rig.dir.path().join("lead")).unwrap();
        let project = rig.project(LOCAL, "chef", "/work/chef");
        let kitchen = rig.bridge.kitchen_of(&project).unwrap();
        let stop = crate::stop::Stop::load(rig.bridge.store().dir());
        let s = Stand {
            stop,
            rig,
            project,
            kitchen,
        };
        for (file, text) in [
            ("execution", "e1"),
            ("session", "s1"),
            ("account", "\"work\""),
            ("role", "sous"),
            ("phase", ""),
            ("alive", "true"),
            ("ready", "true"),
            ("looks", "0"),
            ("registered", "nothing"),
            ("screen", "working"),
            ("dialog", DIALOG),
            // Kitchen gives a session it restarted a limited time to check in.
            (
                "on-status",
                "[ $n -ge 12 ] && [ \"$(cat phase)\" = awaiting_session ] && fails",
            ),
            ("on-press", "takes_tickets"),
        ] {
            s.set(file, text);
        }
        s
    }
    fn set(&self, file: &str, text: &str) {
        fs::write(self.rig.dir.path().join("lead").join(file), text).unwrap();
    }
    fn get(&self, file: &str) -> String {
        fs::read_to_string(self.rig.dir.path().join("lead").join(file))
            .unwrap_or_default()
            .trim()
            .to_string()
    }
    /// The commands that change something, in order.
    fn did(&self) -> Vec<String> {
        (self.rig.calls().into_iter())
            .filter(|c| {
                !matches!(c[0].as_str(), "status" | "peek" | "ls")
                    && !c.iter().any(|a| a == "--check")
            })
            .map(|c| c[0].clone())
            .collect()
    }
    /// Everything the move needs is so: the person owns the lead and both logins.
    fn known(&self) -> Known<'_> {
        Known {
            wordings: STAND_IN,
            person: Box::new(|| Some("me".into())),
            lead_owner: Box::new(|| Some("me".into())),
            login_owners: Box::new(|| {
                vec![owns("work", "me", "p-old"), owns("other", "me", "p-new")]
            }),
            login: Box::new(signed_in),
            claude: Box::new(|| Some("9.9.9".into())),
            stopped: Box::new(|| false),
            stop: Some(&self.stop),
            register: Box::new(|login| {
                self.set("registered", login);
                Ok(())
            }),
            saved_name: Box::new(|name| name),
            kitchens: self.rig.dir.path().join("kitchens"),
        }
    }
    fn run(&self, known: Known) -> std::result::Result<(), String> {
        self.run_within(known, Duration::from_secs(20), Duration::from_secs(20))
    }
    fn lead<'a>(&'a self, known: Known<'a>, ready: Duration, gone: Duration) -> Lead<'a> {
        Lead {
            b: &self.rig.bridge,
            kitchen: &self.kitchen,
            kitchen_id: "i1".into(),
            known,
            waits: Waits {
                poll: Duration::from_millis(1),
                ready,
                gone,
                in_turn: Duration::from_secs(20),
            },
        }
    }
    fn run_within(
        &self,
        known: Known,
        ready: Duration,
        gone: Duration,
    ) -> std::result::Result<(), String> {
        let lead = self.lead(known, ready, gone);
        let began = Cell::new(0);
        let out = lead.run(&to_other(&self.project.id), || {
            began.set(began.get() + 1);
            assert!(self.did().is_empty(), "asked Kitchen before logging it");
            Ok(())
        });
        let moved = self.did().iter().filter(|c| *c == "move").count();
        assert_eq!(began.get(), moved);
        assert_eq!(self.get("two-leads"), "", "started a second lead");
        out.map_err(|e| match e {
            BridgeError::Failed(e) => e,
            e => panic!("{e}"),
        })
    }
    /// The lead is back on its old login with its conversation, and was started once.
    fn assert_went_back(&self, out: std::result::Result<(), String>, why: &str) {
        let said = out.unwrap_err();
        assert!(said.starts_with(LEAD_PROBLEM), "{said}");
        assert!(said.contains(why), "{said}");
        assert!(
            said.ends_with("It is back on Work with its conversation."),
            "{said}"
        );
        assert_eq!(
            self.did().iter().filter(|c| *c == "recover-change").count(),
            1
        );
        for (file, want) in [
            ("execution", "e3"),
            ("session", "s1"),
            ("account", "\"work\""),
            ("ready", "true"),
        ] {
            assert_eq!(self.get(file), want, "{file}");
        }
    }
    fn assert_untouched(&self, out: std::result::Result<(), String>, case: &str) {
        let said = out.unwrap_err();
        assert!(
            said.contains("the lead keeps its account"),
            "{case}: {said}"
        );
        assert_eq!(self.did(), Vec::<String>::new(), "{case}");
    }
}

fn owns(login: &str, user_id: &str, provider_account: &str) -> LoginOwner {
    LoginOwner {
        login: login.into(),
        user_id: user_id.into(),
        provider_account: provider_account.into(),
    }
}

fn signed_in(login: &str) -> Option<SignedInAs> {
    let (provider_account, address) = match login {
        "work" => ("p-old", OLD),
        "other" => ("p-new", NEW),
        _ => return None,
    };
    Some(SignedInAs {
        provider_account: provider_account.into(),
        address: address.into(),
    })
}

fn to_other(project: &str) -> Move {
    Move {
        project: project.into(),
        cook: "sous".into(),
        from: "work".into(),
        from_label: "Work".into(),
        to: "other".into(),
        to_label: "Other".into(),
        active: None,
        renamed: None,
        at_percent: None,
    }
}

#[test]
fn an_engine_without_change_recovery_refuses_before_registering_or_moving() {
    for client_supports in [false, true] {
        let s = Stand::new();
        if client_supports {
            s.set("old-supervisor", "");
        } else {
            s.rig.kitchen_cases(&KITCHEN.replace(
                r#""resume-only","start-delivery","recover-change""#,
                r#""resume-only","start-delivery""#,
            ));
        }
        let account = s.get("account");
        let session = s.get("session");
        let result = s.run(s.known());
        assert!(
            s.did().is_empty(),
            "an unsupported mutation must never be sent"
        );
        assert_eq!(s.get("registered"), "nothing");
        assert_eq!(s.get("account"), account);
        assert_eq!(s.get("session"), session);
        let error = result.unwrap_err();
        assert!(error.contains("safely recover"), "{error}");
    }
}

#[test]
fn the_exact_dialog_is_answered_once_and_the_lead_works_on_its_new_login() {
    let s = Stand::new();
    s.run(s.known()).unwrap();
    assert_eq!(s.did(), ["move", "press"]);
    assert!(s
        .rig
        .calls()
        .iter()
        .any(|c| c.first().is_some_and(|a| a == "move") && c.iter().any(|a| a == "--recoverable")));
    assert_eq!(s.get("pressed"), "3");
    assert_eq!(
        (s.get("execution"), s.get("account")),
        ("e2".into(), "\"other\"".into())
    );
    // Other programs can read a command's arguments, so no address is one.
    let calls = s.rig.calls().concat().join(" ");
    assert!(calls.contains("--account other"), "{calls}");
    assert!(!calls.contains("zqxv"), "{calls}");
}

#[test]
fn a_dialog_that_isnt_word_for_word_the_saved_one_is_never_answered() {
    for (case, dialog) in [
        ("a word changed", DIALOG.replace("continue", "carry on")),
        (
            "a word changed above the choice",
            DIALOG.replace("started as", "begun as"),
        ),
        (
            "a choice added",
            DIALOG.replace("3. Copy", "3. Continue, and don't ask again\n3. Copy"),
        ),
        ("a line above", format!("Other news\n{DIALOG}")),
        ("a line below", format!("{DIALOG}4. Help\n")),
        ("a third account", DIALOG.replace(NEW, "third@zqxv.test")),
        (
            "the accounts the other way round",
            DIALOG
                .replace(OLD, "x")
                .replace(NEW, OLD)
                .replace("as x", &format!("as {NEW}")),
        ),
        (
            "another dialog",
            "Usage limit reached\n1. Wait\n2. Upgrade\n".into(),
        ),
        ("nothing", String::new()),
    ] {
        let s = Stand::new();
        s.set("dialog", &dialog);
        let out = s.run(s.known());
        assert_eq!(s.get("pressed"), "", "{case}");
        s.assert_went_back(out, "Claude Code asked something Yoke doesn't answer");
    }
}

#[test]
fn a_session_or_dialog_that_takes_the_others_place_at_the_press_gets_no_key() {
    for (case, change) in [
        (
            "another session, held by the same dialog",
            "echo e9 > execution; mkdir -p \"$(marks)\"; printf m1 > \"$(marks)/dialog\"",
        ),
        (
            "another dialog with the same words",
            "printf m2 > \"$(marks)/dialog\"",
        ),
    ] {
        let s = Stand::new();
        s.set("before-press", change);
        s.run(s.known()).unwrap_err();
        assert_eq!(s.did()[..2], ["move", "press"], "{case}: pressed once");
        assert_eq!(s.get("pressed"), "", "{case}");
    }
}

#[test]
fn a_kitchen_that_cant_name_the_session_presses_nothing() {
    let s = Stand::new();
    s.set("older", "");
    let out = s.run(s.known());
    assert_eq!(s.get("pressed"), "");
    s.assert_went_back(out, "didn't start taking tickets on Other");
}

#[test]
fn the_same_words_with_no_dialog_open_are_never_answered() {
    let s = Stand::new();
    s.set("no-dialog", "");
    let out = s.run(s.known());
    assert_eq!(s.get("pressed"), "");
    s.assert_went_back(out, "didn't start taking tickets on Other");
}

#[test]
fn a_dialog_left_by_the_old_session_is_never_answered() {
    let s = Stand::new();
    s.set("no-dialog", "");
    let old = s.rig.dir.path().join("kitchens/i1/agents/e1/mailbox");
    fs::create_dir_all(&old).unwrap();
    fs::write(old.join("dialog"), "m0").unwrap();
    let out = s.run(s.known());
    assert_eq!(s.get("pressed"), "");
    s.assert_went_back(out, "didn't start taking tickets on Other");
}

#[test]
fn a_lead_or_login_that_isnt_the_persons_is_left_alone() {
    type Change = fn(&mut Known);
    let cases: [(&str, Change); 15] = [
        ("an unknown version", |k| {
            k.claude = Box::new(|| Some("9.9.10".into()))
        }),
        ("no version", |k| k.claude = Box::new(|| None)),
        ("no saved wording", |k| k.wordings = WORDINGS),
        ("nobody signed in", |k| k.person = Box::new(|| None)),
        ("an empty account id", |k| {
            k.person = Box::new(|| Some(String::new()));
            k.lead_owner = Box::new(|| Some(String::new()));
            k.login_owners =
                Box::new(|| vec![owns("work", "", "p-old"), owns("other", "", "p-new")]);
        }),
        ("someone else's lead", |k| {
            k.lead_owner = Box::new(|| Some("ana".into()))
        }),
        ("a lead with no account id", |k| {
            k.lead_owner = Box::new(|| None)
        }),
        ("someone else's new login", |k| {
            k.login_owners =
                Box::new(|| vec![owns("work", "me", "p-old"), owns("other", "ana", "p-new")]);
        }),
        ("someone else's old login", |k| {
            k.login_owners =
                Box::new(|| vec![owns("work", "ana", "p-old"), owns("other", "me", "p-new")]);
        }),
        ("a new login nobody recorded", |k| {
            k.login_owners = Box::new(|| vec![owns("work", "me", "p-old")]);
        }),
        ("a login two people recorded", |k| {
            k.login_owners = Box::new(|| {
                vec![
                    owns("work", "me", "p-old"),
                    owns("other", "me", "p-new"),
                    owns("other", "ana", "p-new"),
                ]
            });
        }),
        (
            "its account recorded by another person under another login",
            |k| {
                k.login_owners = Box::new(|| {
                    vec![
                        owns("work", "me", "p-old"),
                        owns("other", "me", "p-new"),
                        owns("third", "ana", "p-new"),
                    ]
                });
            },
        ),
        ("a login signed in to another account since", |k| {
            k.login_owners =
                Box::new(|| vec![owns("work", "me", "p-old"), owns("other", "me", "p-before")]);
        }),
        ("a login that names no account", |k| {
            k.login = Box::new(|l| signed_in(l).filter(|_| l == "work"));
        }),
        ("the same account under two logins", |k| {
            k.login_owners =
                Box::new(|| vec![owns("work", "me", "p-old"), owns("other", "me", "p-old")]);
            k.login = Box::new(|_| signed_in("work"));
        }),
    ];
    for (case, change) in cases {
        let s = Stand::new();
        let mut known = s.known();
        change(&mut known);
        s.assert_untouched(s.run(known), case);
    }
}

#[test]
fn a_lead_that_isnt_running_there_is_left_alone() {
    for (file, text) in [
        ("account", "null"),
        ("ready", "false"),
        ("alive", "false"),
        ("phase", "requested"),
        ("role", "eng"),
    ] {
        let s = Stand::new();
        s.set(file, text);
        let said = s.run(s.known()).unwrap_err();
        assert!(
            said.contains("isn't running on that account"),
            "{file}: {said}"
        );
        assert!(s.did().is_empty(), "{file}");
    }
}

/// Each change comes after the first checks passed, while the dialog is on screen.
#[test]
fn what_changes_between_the_checks_and_the_key_stops_the_key() {
    for case in [
        "signed out",
        "someone else signed in",
        "login taken back",
        "login changed",
        "login changed to another of theirs",
        "lead's owner changed",
    ] {
        let s = Stand::new();
        // The first ask is before the move. The next is the dialog's first check, and the one after
        // it, right before the key.
        let asks = Cell::new(0);
        let late = || asks.replace(asks.get() + 1) >= 2;
        let mut known = s.known();
        match case {
            "signed out" => known.person = Box::new(|| (!late()).then(|| "me".into())),
            "someone else signed in" => {
                known.person = Box::new(|| Some(if late() { "ana" } else { "me" }.into()));
            }
            "login taken back" => {
                known.login_owners = Box::new(|| {
                    let mut all = vec![owns("work", "me", "p-old"), owns("other", "me", "p-new")];
                    all.truncate(if late() { 1 } else { 2 });
                    all
                });
            }
            "login changed to another of theirs" => {
                known.login_owners = Box::new(|| {
                    vec![
                        owns("work", "me", "p-old"),
                        owns("other", "me", "p-new"),
                        owns("other", "me", "p-later"),
                    ]
                });
                known.login = Box::new(|l| {
                    let mut now = signed_in(l)?;
                    if asks.replace(asks.get() + 1) >= 4 && l == "other" {
                        now.provider_account = "p-later".into();
                        now.address = "later@zqxv.test".into();
                    }
                    Some(now)
                });
            }
            "login changed" => {
                known.login = Box::new(|l| {
                    let mut now = signed_in(l)?;
                    // Asked twice each time, for the old login and the new.
                    if asks.replace(asks.get() + 1) >= 4 && l == "other" {
                        now.provider_account = "p-later".into();
                    }
                    Some(now)
                });
            }
            _ => known.lead_owner = Box::new(|| (!late()).then(|| "me".into())),
        }
        let out = s.run(known);
        assert_eq!(s.get("pressed"), "", "{case}");
        assert!(asks.get() > 2, "{case}");
        s.assert_went_back(out, "");
    }
}

#[test]
fn a_dialog_that_changes_between_the_check_and_the_key_isnt_answered() {
    // The first peek checks it, the second checks again right before the key.
    for (case, change) in [
        ("its words", "sed 's/continue/carry on/' dialog > screen"),
        (
            "another dialog with the same words",
            "echo m2 > \"$(marks)/dialog\"",
        ),
        ("closed", "rm -f \"$(marks)/dialog\""),
    ] {
        let s = Stand::new();
        s.set("peeks", "0");
        s.set("on-peek", &format!("p=$(($(cat peeks) + 1)); echo $p > peeks; [ $p -eq 1 ] && {{ cat screen > now; {change}; cp screen next; cp now screen; : > swap; }}; [ $p -eq 2 ] && cp next screen"));
        let out = s.run(s.known());
        assert_eq!(s.get("pressed"), "", "{case}");
        s.assert_went_back(out, "");
    }
}

#[test]
fn a_dialog_that_isnt_all_drawn_yet_is_answered_once_it_is() {
    let s = Stand::new();
    s.set("peeks", "0");
    s.set("on-peek", "p=$(($(cat peeks) + 1)); echo $p > peeks; [ $p -eq 1 ] && head -2 dialog > screen; [ $p -eq 2 ] && cp dialog screen");
    s.run(s.known()).unwrap();
    assert_eq!(s.get("pressed"), "3");
}

#[test]
fn a_lead_kitchen_restarted_again_since_isnt_answered() {
    let s = Stand::new();
    // Looks: before the move, the dialog's, and the one right before the key.
    s.set("on-status", "[ $n -eq 3 ] && { echo e9 > execution; echo s9 > session; }\n[ $n -ge 12 ] && [ \"$(cat phase)\" = awaiting_session ] && { echo s1 > session; fails; }");
    let out = s.run(s.known());
    assert_eq!(s.get("pressed"), "");
    s.assert_went_back(out, "");
}

/// Another session of the lead, put in place of the one this move started. Its dialog reads the
/// same.
const ANOTHER: &str = "mkdir -p ../kitchens/i1/agents/e9/mailbox; echo m1 > ../kitchens/i1/agents/e9/mailbox/dialog; echo e9 > execution";

/// Someone else's change to the lead is under way, with the very dialog this move would answer.
#[test]
fn a_move_kitchen_refuses_never_answers_the_dialog_of_another() {
    let s = Stand::new();
    s.set(
        "refuses-move",
        &format!("{ANOTHER}; cp dialog screen; echo '\"other\"' > account; echo awaiting_session > phase; echo false > ready"),
    );
    let said = s.run(s.known()).unwrap_err();
    assert_eq!(s.get("pressed"), "");
    assert_eq!(s.did(), ["move"]);
    assert_eq!(
        said,
        format!("{LEAD_PROBLEM}Kitchen refused the move because the lead is already changing, so Yoke did nothing more. Check on the lead's live screen that it takes messages.")
    );
}

#[test]
fn a_move_whose_reply_is_lost_answers_nothing() {
    let s = Stand::new();
    s.set("slow-move", "");
    let within = Duration::from_secs(20);
    let mut lead = s.lead(s.known(), within, within);
    lead.waits.in_turn = Duration::from_secs(3);
    let out = lead.run(&to_other(&s.project.id), || Ok(()));
    assert!(out.unwrap_err().to_string().contains(LEAD_PROBLEM));
    assert_eq!(s.get("pressed"), "");
    assert_eq!(s.get("execution"), "e3");
}

/// Kitchen can begin, and then the command fails: that isn't Kitchen refusing.
#[test]
fn a_move_whose_reply_cant_be_read_answers_nothing_and_goes_back() {
    let s = Stand::new();
    s.set("garbled-reply", "");
    let out = s.run(s.known());
    assert_eq!(s.get("pressed"), "");
    s.assert_went_back(out, "didn't start taking tickets on Other");
}

#[test]
fn a_session_that_replaces_the_moves_own_isnt_answered() {
    // The second peek and the third look are the last of each before the key.
    let ends = "[ $n -ge 12 ] && [ \"$(cat phase)\" = awaiting_session ] && fails";
    for case in [
        "during the last peek",
        "before the last look",
        "between two rounds",
    ] {
        let s = Stand::new();
        if case == "during the last peek" {
            s.set("peeks", "0");
            s.set(
                "on-peek",
                &format!(
                    "p=$(($(cat peeks) + 1)); echo $p > peeks; [ $p -eq 2 ] && {{ {ANOTHER}; }}"
                ),
            );
        } else {
            s.set(
                "on-status",
                &format!("[ $n -eq 3 ] && {{ {ANOTHER}; }}\n{ends}"),
            );
        }
        // With no dialog up in its first session, the move looks again and finds the other's.
        if case == "between two rounds" {
            s.set("no-dialog", "");
        }
        let out = s.run(s.known());
        assert_eq!(s.get("pressed"), "", "{case}");
        s.assert_went_back(out, "");
    }
}

#[test]
fn a_session_on_another_login_isnt_answered() {
    let s = Stand::new();
    s.set("on-status", "[ $n -eq 2 ] && echo '\"third\"' > account\n[ $n -ge 12 ] && [ \"$(cat phase)\" = awaiting_session ] && fails");
    let out = s.run(s.known());
    assert_eq!(s.get("pressed"), "");
    s.assert_went_back(out, "");
}

/// A dialog closed and opened again since the last peek, while Yoke waited for its turn.
#[test]
fn another_dialog_since_the_last_peek_isnt_answered() {
    let s = Stand::new();
    s.set("on-status", "[ $n -eq 3 ] && echo m2 > \"$(marks)/dialog\"\n[ $n -ge 12 ] && [ \"$(cat phase)\" = awaiting_session ] && fails");
    let out = s.run(s.known());
    assert_eq!(s.get("pressed"), "");
    s.assert_went_back(out, "");
}

#[test]
fn signing_out_during_the_last_reads_stops_the_key() {
    for (case, file, last) in [("the last peek", "peeks", 2), ("the last look", "looks", 3)] {
        let s = Stand::new();
        s.set("peeks", "0");
        s.set("on-peek", "echo $(($(cat peeks) + 1)) > peeks");
        let mut known = s.known();
        known.person =
            Box::new(|| (s.get(file).parse::<u32>().unwrap_or(0) < last).then(|| "me".into()));
        let out = s.run(known);
        assert_eq!(s.get("pressed"), "", "{case}");
        s.assert_went_back(out, "");
    }
}

#[test]
fn stop_before_the_move_leaves_the_lead_and_after_it_presses_and_starts_nothing() {
    let s = Stand::new();
    let mut known = s.known();
    known.stopped = Box::new(|| true);
    assert!(s.run(known).unwrap_err().contains("Stop is on"));
    assert!(s.did().is_empty());

    // Asked right before the move, right before the key, and at the end of each round.
    for (case, allowed) in [
        ("before the key", 1),
        ("while waiting for the session to exit", 3),
    ] {
        let s = Stand::new();
        let asks = Cell::new(0);
        let mut known = s.known();
        known.stopped = Box::new(|| asks.replace(asks.get() + 1) >= allowed);
        if allowed > 1 {
            s.set("on-press", "fails");
        }
        let said = s.run(known).unwrap_err();
        assert!(said.starts_with(LEAD_PROBLEM), "{case}: {said}");
        assert!(said.contains("Resume"), "{case}: {said}");
        assert!(!s.did().contains(&"recover-change".to_string()), "{case}");
        assert_eq!(s.get("pressed").is_empty(), allowed == 1, "{case}");
    }
}

/// The copy has a conversation id of its own, which a Kitchen without kitchen-plow#47 takes for
/// another conversation, so it ends the move.
#[test]
fn a_copy_kitchen_refuses_brings_the_lead_back_on_its_old_login() {
    let s = Stand::new();
    s.set("on-press", "fails");
    let out = s.run(s.known());
    assert_eq!(
        s.did(),
        ["move", "press", "recover-change", "start-delivery"]
    );
    s.assert_went_back(out, "didn't start taking tickets on Other");
}

#[test]
fn a_key_that_does_nothing_isnt_pressed_twice() {
    let s = Stand::new();
    s.set("on-press", ":");
    let out = s.run(s.known());
    assert_eq!(s.get("pressed"), "3");
    s.assert_went_back(out, "didn't start taking tickets on Other");
}

#[test]
fn a_dialog_that_comes_after_the_time_is_up_isnt_answered() {
    let s = Stand::new();
    let out = s.run_within(s.known(), Duration::ZERO, Duration::from_secs(20));
    assert_eq!(s.get("pressed"), "");
    // With no time left for the old login either, it says it can't tell.
    let said = out.unwrap_err();
    assert!(said.contains("Other"), "{said}");
}

/// A new lead that is late but works is the one lead there is, so it stays.
#[test]
fn a_new_lead_that_is_ready_late_is_kept_and_the_old_one_isnt_started() {
    let s = Stand::new();
    s.set("no-dialog", "");
    s.set("on-status", "[ $n -eq 6 ] && takes_tickets");
    s.run_within(s.known(), Duration::ZERO, Duration::from_secs(20))
        .unwrap();
    assert_eq!(s.did(), ["move"]);
}

#[test]
fn a_new_session_that_wont_exit_keeps_the_old_lead_from_starting() {
    let s = Stand::new();
    s.set("on-status", "[ $n -eq 6 ] && { echo failed > phase; }");
    s.set("on-press", ":");
    let said = s
        .run_within(
            s.known(),
            Duration::from_secs(20),
            Duration::from_millis(300),
        )
        .unwrap_err();
    assert!(said.contains("didn't start a second lead"), "{said}");
    assert!(said.contains("no working lead"), "{said}");
    assert!(!s.did().contains(&"recover-change".to_string()));
}

#[test]
fn a_session_that_exits_late_is_waited_for_before_the_old_lead_starts() {
    let s = Stand::new();
    s.set(
        "on-press",
        "echo failed > phase; echo $(cat looks) > pressed-at",
    );
    s.set("on-status", "[ -e pressed-at ] && [ $n -ge $(($(cat pressed-at) + 8)) ] && [ \"$(cat phase)\" = failed ] && echo false > alive");
    let out = s.run(s.known());
    s.assert_went_back(out, "");
}

#[test]
fn a_move_kitchen_never_ends_starts_nothing_and_says_so() {
    let s = Stand::new();
    s.set("no-dialog", "");
    s.set("on-status", ":");
    let ms = Duration::from_millis;
    let said = s.run_within(s.known(), ms(100), ms(200)).unwrap_err();
    assert!(said.contains("Kitchen hasn't ended the move"), "{said}");
    assert_eq!(s.did(), ["move"]);
}

#[test]
fn an_unfinished_account_change_keeps_its_conversation_and_names_the_recovery_limit() {
    for code in ["binding_unknown", "still_exiting"] {
        let s = Stand::new();
        s.set("on-press", "fails");
        s.set("refuses-resume", code);
        let saved = s.get("session");
        let said = s
            .run_within(s.known(), Duration::from_secs(2), Duration::from_secs(2))
            .unwrap_err();
        assert!(
            said.contains("change of account remains unfinished"),
            "{said}"
        );
        assert!(said.contains("File a ticket from Help"), "{said}");
        assert!(!said.contains("Stop everything, then Resume"));
        assert_eq!(s.get("session"), saved);
        assert!(s.did().iter().all(|c| c != "open"));
    }
}

#[test]
fn going_back_that_fails_says_there_is_no_working_lead_and_what_to_do() {
    let s = Stand::new();
    s.set("on-press", "fails");
    s.set("no-resume", "");
    let said = s
        .run_within(s.known(), Duration::from_secs(2), Duration::from_secs(20))
        .unwrap_err();
    assert!(said.contains("the project has no working lead"), "{said}");
    assert!(
        said.ends_with("File a ticket from Help to finish recovery safely."),
        "{said}"
    );
}

/// The old session didn't close, so Kitchen started no other.
#[test]
fn an_old_session_that_wont_close_is_named_as_the_one_still_there() {
    let s = Stand::new();
    s.set(
        "on-status",
        "[ \"$(cat phase)\" = awaiting_session ] && { echo e1 > execution; echo failed > phase; }",
    );
    let ms = Duration::from_millis;
    let said = s
        .run_within(s.known(), Duration::from_secs(20), ms(200))
        .unwrap_err();
    assert!(said.contains("Its session on Work didn't close"), "{said}");
    assert!(!said.contains("second lead"), "{said}");
    assert_eq!(s.did(), ["move"]);
}

#[test]
fn stop_while_the_old_lead_starts_again_says_resume_starts_it() {
    let s = Stand::new();
    s.set("on-press", "fails");
    s.set("no-resume", "");
    let mut known = s.known();
    known.stopped = Box::new(|| s.did().contains(&"recover-change".to_string()));
    let said = s.run(known).unwrap_err();
    assert!(said.ends_with("Resume starts it again."), "{said}");
    assert!(!said.contains("no working lead"), "{said}");
}

#[test]
fn a_move_kitchen_refuses_leaves_the_lead_running() {
    let s = Stand::new();
    s.set("refuses-move", "");
    let said = s.run(s.known()).unwrap_err();
    assert_eq!(
        said,
        format!("{LEAD_PROBLEM}Kitchen didn't move it, so the lead stays on Work.")
    );
    assert_eq!(s.did(), ["move"]);
    assert_eq!(
        (s.get("execution"), s.get("alive")),
        ("e1".into(), "true".into())
    );
}

/// The app's own way in, with the stand-in's lead for the one it would make.
struct Through<'a> {
    live: super::super::Live<'a>,
    lead: Lead<'a>,
    project: &'a Project,
    under_way: RefCell<String>,
}

impl super::super::Mover for Through<'_> {
    fn stopped(&self) -> bool {
        false
    }
    fn read(
        &self,
    ) -> Result<(
        Vec<super::super::Cook>,
        Vec<super::super::Listed>,
        Option<super::super::Who>,
    )> {
        unreachable!("the move is given")
    }
    fn apply(&self, m: &Move, how: &str) -> Result<super::super::Applied> {
        self.live.move_lead(&self.lead, self.project, m, how)
    }
    fn log(&self, m: &Move, how: &str) -> Result<()> {
        *self.under_way.borrow_mut() = super::super::move_log(self.live.b.store())?;
        self.live.log(m, how)
    }
    fn log_failure(&self, m: &Move, error: &BridgeError) -> Result<()> {
        *self.under_way.borrow_mut() = super::super::move_log(self.live.b.store())?;
        self.live.log_failure(m, error)
    }
}

/// Under way before Kitchen is asked, then how it ended, with the undo, and never an address.
#[test]
fn the_move_and_how_it_ended_are_in_the_log() {
    use super::super::*;
    for (worked, how) in [(true, "auto"), (false, "button")] {
        let s = Stand::new();
        if !worked {
            s.set("on-press", "fails");
        }
        let store = s.rig.bridge.store();
        let stop = crate::stop::Stop::load(store.dir());
        let m = to_other(&s.project.id);
        let t = Through {
            live: Live {
                b: &s.rig.bridge,
                stop: &stop,
                threads: None,
            },
            lead: s.lead(s.known(), Duration::from_secs(20), Duration::from_secs(20)),
            project: &s.project,
            under_way: RefCell::default(),
        };
        let out = attempt(&t, m.clone(), how, now_secs());
        let pending = if worked {
            LEAD_PENDING
        } else {
            LEAD_BUTTON_PENDING
        };
        let under_way: serde_json::Value = serde_json::from_str(&t.under_way.borrow()).unwrap();
        assert_eq!(under_way["how"], pending);
        let log = move_log(store).unwrap();
        let lines: Vec<serde_json::Value> = log
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 2, "{log}");
        for l in &lines {
            let ends = (l["cook"].as_str(), l["from"].as_str(), l["to"].as_str());
            assert_eq!(ends, (Some("sous"), Some("work"), Some("other")));
        }
        assert!(!log.contains("zqxv"), "{log}");
        assert!(pending_leads(&log).is_empty());
        let key = (m.project.clone(), m.cook.clone());
        let held = held_until(store, now_secs()).unwrap();
        if worked {
            assert_eq!(out.unwrap(), Outcome::Moved { moved: m });
            assert_eq!(lines[1]["how"], "auto");
            assert_eq!(lines[1]["undo"], "move sous back to Work");
            assert!(held.is_empty() && handoff_failures(store).unwrap().is_empty());
        } else {
            assert!(out.is_err());
            assert_eq!(lines[1]["how"], "failed");
            assert_eq!(
                lines[1]["detail"],
                "The lead didn't start taking tickets on Other. It is back on Work with its conversation."
            );
            // The banner tells the person, and the watcher doesn't try it again by itself.
            assert_eq!(handoff_failures(store).unwrap().len(), 1);
            assert_eq!(held.get(&key), Some(&None));
        }
    }
}

/// Move back, as the app asks for it: the roster never lists the lead.
#[test]
fn a_moved_lead_can_be_moved_back() {
    use super::super::*;
    let s = Stand::new();
    let store = s.rig.bridge.store();
    let stop = crate::stop::Stop::load(store.dir());
    let m = to_other(&s.project.id);
    log_move(store, &m, "auto", now_secs()).unwrap();
    s.set("account", "\"other\"");
    s.set("on-press", "takes_tickets; echo '\"work\"' > account");
    s.set(
        "dialog",
        &DIALOG
            .replace(OLD, "x")
            .replace(NEW, OLD)
            .replace("as x", &format!("as {NEW}")),
    );
    let t = Through {
        live: Live {
            b: &s.rig.bridge,
            stop: &stop,
            threads: None,
        },
        lead: s.lead(s.known(), Duration::from_secs(20), Duration::from_secs(20)),
        project: &s.project,
        under_way: RefCell::default(),
    };
    let last = last_move(store).unwrap().unwrap().moved;
    assert!(matches!(move_back(&t, &last), Ok(Outcome::Moved { .. })));
    assert_eq!(
        (s.get("pressed"), s.get("account")),
        ("3".into(), "\"work\"".into())
    );
    assert_eq!(last_move(store).unwrap(), None);
}

/// The app's own Stop, which the stand-in's other tests replace with an answer of their own.
#[test]
fn the_apps_stop_keeps_the_move_from_starting() {
    let s = Stand::new();
    let stop = crate::stop::Stop::load(s.rig.bridge.store().dir());
    let mut known = s.known();
    known.stop = Some(&stop);
    s.run(known).unwrap();

    let s = Stand::new();
    fs::write(
        s.rig.bridge.store().dir().join(crate::stop::FILE),
        "unreadable, so stopped",
    )
    .unwrap();
    let stop = crate::stop::Stop::load(s.rig.bridge.store().dir());
    assert!(stop.is_stopped());
    let mut known = s.known();
    known.stop = Some(&stop);
    assert!(s.run(known).unwrap_err().contains("Stop is on"));
    assert!(s.did().is_empty());
}

/// Kitchen knows a login only once it is in its `kitchen.json`, and may call it by a person's name.
#[test]
fn a_login_is_registered_with_kitchen_and_known_by_the_name_a_person_gave_it() {
    let s = Stand::new();
    let store = s.rig.bridge.store();
    let account = |id: &str| serde_json::json!({"id": id, "provider": "claude", "label": id, "dir": format!("/logins/{id}"), "expected_email": null});
    fs::write(
        store.dir().join("accounts.json"),
        serde_json::json!({"accounts": [account("lead-reg-a"), account("lead-reg-b")]}).to_string(),
    )
    .unwrap();
    let stop = crate::stop::Stop::load(store.dir());
    let known = Known::on_this_mac(&s.rig.bridge, &s.project, &stop);
    (known.register)("lead-reg-a").unwrap();
    assert!((known.register)("lead-reg-none").is_err());
    let file = fs::read_to_string(launch::kitchen_root().join("kitchen.json")).unwrap();
    let file: serde_json::Value = serde_json::from_str(&file).unwrap();
    assert_eq!(
        file["accounts"]["lead-reg-a"]["config_dir"],
        "/logins/lead-reg-a"
    );
    assert_eq!((known.saved_name)("lead-reg-a".into()), "lead-reg-a");
    assert_eq!((known.saved_name)("unheard-of".into()), "unheard-of");
    // The same login under a name a person gave it there.
    let named = crate::accounts::Account {
        id: "lead-reg-mine".into(),
        ..crate::accounts::find(store, "lead-reg-a").unwrap()
    };
    let launcher = launch::launcher_of(store, &named);
    launch::set_kitchen_account(store, &launch::kitchen_root(), &named, &launcher).unwrap();
    assert_eq!((known.saved_name)("lead-reg-mine".into()), "lead-reg-a");

    // A lead Kitchen has on `mine`, a name for the login Yoke calls `work`.
    let s = Stand::new();
    s.set("account", "\"mine\"");
    s.set("on-press", "fails");
    let mut known = s.known();
    known.saved_name = Box::new(|name| if name == "mine" { "work".into() } else { name });
    let said = s.run(known).unwrap_err();
    assert!(
        said.ends_with("It is back on Work with its conversation."),
        "{said}"
    );
}

/// The app as built: nothing it reads on this Mac says a login is anyone's.
#[test]
fn as_built_no_login_is_anyones_so_no_lead_moves() {
    let s = Stand::new();
    let stop = crate::stop::Stop::load(s.rig.bridge.store().dir());
    let known = Known::on_this_mac(&s.rig.bridge, &s.project, &stop);
    assert!((known.login_owners)().is_empty() && known.wordings.is_empty());
    s.assert_untouched(s.run(known), "as built");
}
