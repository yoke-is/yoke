use super::*;
use crate::bridge::tests::Rig;
use crate::room::tests::FakeMembers;
use crate::room::{Ack, Answer, Frame, GuestAsk, HostRoom, Sous, Undelivered};
use crate::seal::{RoomKey, Sender};
use crate::store::KitchenRef;

fn member(id: &str, role: RoomRole) -> Member {
    Member {
        id: id.into(),
        name: id.into(),
        admitted: true,
        role,
        ..Default::default()
    }
}

/// The relay's member list with Ana, in `role`, and a Viewer.
fn ana_as(role: RoomRole) -> FakeMembers {
    FakeMembers(vec![member("ana", role), member("zed", RoomRole::Viewer)])
}

/// `project`'s room, connected, with Ana an Admin of it.
fn open_room(rig: &Rig, project: &str) -> HostRoom {
    let ana = ana_as(RoomRole::Owner);
    let mut room = room::new_room(project, "https://relay.invalid", "r1", "org", 0);
    room.members = ana.0.clone();
    let mut open = HostRoom::new(rig.bridge.store().dir(), room).unwrap();
    open.refresh(&ana).unwrap();
    open
}

/// The Owner's projects Notes and Plans, which Ana is an Admin of, and Launch.
struct Desk {
    rig: Rig,
    notes: String,
    plans: String,
    launch: String,
    notes_room: HostRoom,
    plans_room: HostRoom,
}

impl Desk {
    fn new() -> Desk {
        let rig = Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"rowan","role":"cook","state":"idle","active":null}]}"#,
        );
        let [notes, plans, launch] = ["Notes", "Plans", "Launch"].map(|name| {
            let folder = rig.dir.path().join(name);
            let kitchen = KitchenRef {
                host: crate::store::LOCAL.into(),
                name: "chef".into(),
            };
            let store = rig.bridge.store();
            let added = store.add_project(name, folder.to_str().unwrap(), kitchen);
            added.unwrap().id
        });
        Desk {
            notes_room: open_room(&rig, &notes),
            plans_room: open_room(&rig, &plans),
            rig,
            notes,
            plans,
            launch,
        }
    }

    fn dir(&self) -> &Path {
        self.rig.bridge.store().dir()
    }

    fn links(&self) -> ProjectLinks<'_> {
        let bridge = &self.rig.bridge;
        ProjectLinks::switched(bridge, true)
    }

    /// Link Notes to Plans, so that Notes reads it, as the Owner or Ana (`by`).
    fn link(&self, by: &str) -> Result<(), Refused> {
        self.links().add(&self.notes, &self.plans, by, "Dana")
    }

    /// The Owner's link the other way.
    fn link_back(&self) {
        self.links()
            .add(&self.plans, &self.notes, "", "Dana")
            .unwrap();
    }

    fn may_read(&self) -> Result<Grant<'_>, Refused> {
        self.links().may_read(&self.notes, &self.plans)
    }

    fn reads(&self) -> bool {
        let got = self.may_read().err();
        assert!(got.is_none_or(|why| why == Refused::No), "{got:?}");
        got.is_none()
    }

    fn set(&self, share_data: &str) -> Result<(), Refused> {
        self.links().set(&self.plans, share_data, "Dana")
    }

    fn write(&self, saved: Value) {
        write_json(&self.dir().join(FILE), &saved).unwrap();
    }

    fn saved(&self) -> Value {
        read_json(&self.dir().join(FILE)).unwrap().unwrap()
    }

    /// Who made each link there is.
    fn makers(&self) -> Vec<Value> {
        let saved = self.saved();
        let links = saved["links"].as_array().unwrap().iter();
        links.map(|l| l["by"].clone()).collect()
    }

    fn view(&self, project: &str) -> Value {
        self.links().view(project, "", false).unwrap()
    }

    fn log(&self) -> Vec<Value> {
        let text = std::fs::read_to_string(self.dir().join(LOG)).unwrap();
        let lines = text.lines().map(serde_json::from_str);
        lines.collect::<Result<_, _>>().unwrap()
    }

    /// What is in `project`'s audit log.
    fn audited(&self, project: &str) -> Vec<audit::Entry> {
        audit::read(self.dir(), project).unwrap().entries
    }
}

#[test]
fn a_projects_setting_says_who_may_link_it_and_whose_links_hold() {
    let (open, locked, owner_only) = (json!(null), json!("locked"), json!("owner_only"));
    let desk = Desk::new();
    // What pauses the Owner's link, and an Admin's.
    for (setting, owner, admin) in [
        (None, &open, &open),
        (Some("admins"), &open, &open),
        (Some("owner"), &open, &owner_only),
        (Some("none"), &locked, &locked),
        (Some("everyone"), &locked, &locked),
    ] {
        for (by, paused) in [("", owner), ("ana", admin)] {
            let case = format!("{setting:?} by {by:?}");
            let settings = match setting {
                Some(s) => json!({ &desk.plans: s }),
                None => json!({}),
            };
            let made = if paused.is_null() {
                Ok(())
            } else {
                Err(Refused::No)
            };
            desk.write(json!({ "settings": settings }));
            assert_eq!(desk.link(by), made, "{case}");
            assert_eq!(desk.reads(), made.is_ok(), "{case}");
            // One made before the setting was this.
            let link = json!({ "id": "lnk_1", "reader": desk.notes, "source": desk.plans,
                "by": by, "by_name": "x", "at": 1 });
            desk.write(json!({ "settings": settings, "links": [link] }));
            assert_eq!(desk.reads(), made.is_ok(), "{case}");
            assert_eq!(
                &desk.view(&desk.notes)["links"][0]["paused"],
                paused,
                "{case}"
            );
        }
    }
}

#[test]
fn anyone_who_isnt_an_admin_of_both_gets_the_answer_a_missing_project_gets() {
    let mut desk = Desk::new();
    let (notes, plans) = (desk.notes.clone(), desk.plans.clone());
    let refused = |desk: &Desk, reader: &str, source: &str, by: &str| {
        let why = desk.links().add(reader, source, by, "x").unwrap_err();
        assert_eq!(why.to_string(), "You can't link that project.");
    };
    refused(&desk, &notes, "NOSUCHPROJECT", "");
    refused(&desk, "NOSUCHPROJECT", &plans, "");
    refused(&desk, &notes, &notes, "");
    refused(&desk, &notes, &plans, "zed");
    // An Admin of one of the two only, whichever it is.
    desk.plans_room.merge(ana_as(RoomRole::Lead).0);
    refused(&desk, &notes, &plans, "ana");
    refused(&desk, &plans, &notes, "ana");
    // One of the Owner's other Macs is no project.
    let store = desk.rig.bridge.store();
    store.set_remote_agent(&plans, true).unwrap();
    refused(&desk, &notes, &plans, "");
    assert!(desk.view(&notes)["offers"].as_array().unwrap().len() == 1);
    assert!(!desk.dir().join(FILE).exists(), "nothing was linked");
}

#[test]
fn the_window_gets_one_record_seen_from_each_side() {
    let desk = Desk::new();
    let (notes, plans, launch) = (&desk.notes, &desk.plans, &desk.launch);
    desk.link("ana").unwrap();
    desk.link("").unwrap();
    assert_eq!(desk.makers(), ["ana"], "linked once");
    desk.set("owner").unwrap();
    let link = desk.saved()["links"][0].clone();
    let seen = |way: &str, project: &str, name: &str| {
        json!({ "id": link["id"], "way": way, "project": project, "name": name,
            "by_name": "Dana", "at": link["at"], "paused": "owner_only", "may_remove": true })
    };
    assert_eq!(
        desk.view(notes),
        json!({ "on": true, "share_data": "admins", "may_set": true,
            "links": [seen("reads", plans, "Plans")],
            "offers": [{ "project": plans, "name": "Plans" }, { "project": launch, "name": "Launch" }],
            "left_out": null }),
        "the Owner's own link would work, so Plans is offered too"
    );
    let ana = desk.links().view(notes, "ana", false).unwrap();
    assert_eq!(ana["offers"], json!([]), "Ana's wouldn't");
    // It goes one way, so Plans can still be linked to Notes. Launch refuses, and nothing says so.
    desk.links().set(launch, "none", "Dana").unwrap();
    assert_eq!(
        desk.links().view(plans, "", true).unwrap(),
        json!({ "on": true, "share_data": "owner", "may_set": true,
            "links": [seen("read_by", notes, "Notes")],
            "offers": [{ "project": notes, "name": "Notes" }], "left_out": "elsewhere" })
    );
    assert_eq!(desk.view("NOSUCHPROJECT"), json!({ "on": false }));
}

#[test]
fn a_link_goes_one_way_and_doesnt_chain() {
    let desk = Desk::new();
    let (notes, plans, launch) = (&desk.notes, &desk.plans, &desk.launch);
    desk.link("").unwrap();
    desk.links().add(plans, launch, "", "Dana").unwrap();
    assert!(desk.reads() && desk.links().may_read(plans, launch).is_ok());
    assert!(desk.links().may_read(plans, notes).is_err());
    assert!(desk.links().may_read(notes, launch).is_err());
}

#[test]
fn locking_pauses_a_link_and_unlocking_brings_it_back() {
    let desk = Desk::new();
    desk.link("ana").unwrap();
    for (setting, reads) in [
        ("none", false),
        ("admins", true),
        ("owner", false),
        ("admins", true),
    ] {
        let given = desk.may_read();
        desk.set(setting).unwrap();
        assert_eq!(desk.reads(), reads, "{setting}");
        assert_eq!(desk.makers(), ["ana"], "{setting}");
        // Leave to read that was given before the change is no use after it.
        let answer = given.and_then(|g| g.answer("rowan", Kind::Task, vec!["t-1".into()]));
        assert_eq!(answer.err(), Some(Refused::No), "{setting}");
    }
    assert!(desk.audited(&desk.plans).is_empty());
}

#[test]
fn a_maker_who_stops_being_an_admin_of_the_source_ends_the_link_for_good() {
    type Out = fn(&mut HostRoom);
    let ways: [(&str, Out); 4] = [
        ("removed, and invited again", |r| {
            let mut all = ana_as(RoomRole::Owner).0;
            all[0].admitted = false;
            r.merge(all)
        }),
        ("another role", |r| r.merge(ana_as(RoomRole::Lead).0)),
        ("removed", |r| {
            r.revoke("ana", &ana_as(RoomRole::Owner)).unwrap()
        }),
        ("off the relay's list", |r| {
            r.merge(vec![member("zed", RoomRole::Viewer)])
        }),
    ];
    for (way, out) in ways {
        let mut desk = Desk::new();
        desk.link("ana").unwrap();
        desk.link_back();
        let into = desk.links().add(&desk.launch, &desk.plans, "", "Dana");
        assert!(into.is_ok() && desk.reads(), "{way}");
        out(&mut desk.plans_room);
        // Ended as it happened, before anything reads the links. The Owner's own stay.
        assert_eq!(desk.makers(), ["", ""], "{way}");
        assert_eq!(desk.log().last().unwrap()["action"], "end", "{way}");
        // An Admin again: that takes a new link.
        desk.plans_room = open_room(&desk.rig, &desk.plans);
        assert!(!desk.reads(), "{way}");
        desk.link("ana").unwrap();
        assert!(desk.reads(), "{way}");
        // One who leaves only the project that reads keeps it.
        out(&mut desk.notes_room);
        assert!(desk.reads(), "{way}");
    }
}

#[test]
fn a_maker_the_saved_room_doesnt_have_as_an_admin_ends_the_link() {
    let mut waiting = member("ana", RoomRole::Owner);
    waiting.admitted = false;
    for saved in [
        member("bo", RoomRole::Owner),
        waiting,
        member("ana", RoomRole::Lead),
    ] {
        let desk = Desk::new();
        desk.link("ana").unwrap();
        let file = room::path(desk.dir(), &desk.plans);
        let mut room: Value = read_json(&file).unwrap().unwrap();
        room["members"] = json!([saved]);
        write_json(&file, &room).unwrap();
        assert!(!desk.reads() && desk.makers().is_empty(), "{saved:?}");
    }
}

#[test]
fn a_lost_role_ends_the_link_even_if_the_history_couldnt_say_so_then() {
    let mut desk = Desk::new();
    desk.link("ana").unwrap();
    // A folder where the history goes.
    let log = desk.dir().join(LOG);
    std::fs::remove_file(&log).unwrap();
    std::fs::create_dir(&log).unwrap();
    desk.plans_room.merge(ana_as(RoomRole::Lead).0);
    desk.plans_room = open_room(&desk.rig, &desk.plans);
    assert_eq!(desk.may_read().err(), Some(Refused::Unread));
    std::fs::remove_dir(&log).unwrap();
    assert!(!desk.reads() && desk.makers().is_empty());
    let line = &desk.log()[0];
    assert_eq!(
        [&line["action"], &line["after"]["ended"]],
        ["end", NOT_ADMIN]
    );
}

#[test]
fn the_owner_linking_a_pair_whose_link_is_paused_gets_one_that_works() {
    let desk = Desk::new();
    desk.link("ana").unwrap();
    let old = desk.saved()["links"][0].clone();
    desk.set("owner").unwrap();
    desk.link("").unwrap();
    assert!(desk.reads() && desk.makers() == [""]);
    assert_eq!(desk.log().last().unwrap()["before"], old);
}

#[test]
fn while_the_room_cant_say_who_is_in_it_an_admins_link_waits_and_the_owners_holds() {
    let mut desk = Desk::new();
    desk.link("ana").unwrap();
    desk.link_back();
    desk.plans_room.lost_track();
    assert!(!desk.reads());
    let shown = desk.view(&desk.notes)["links"].clone();
    let paused = [&shown[0]["paused"], &shown[1]["paused"]];
    assert_eq!(paused, [&json!("offline"), &json!(null)]);
    assert!(desk.links().may_read(&desk.plans, &desk.notes).is_ok());
    desk.plans_room.refresh(&ana_as(RoomRole::Owner)).unwrap();
    assert!(desk.reads(), "it wasn't ended");
    // Nor by a list that raced a change here, which may leave out someone who is in it.
    let raced = desk.plans_room.changes() + 1;
    (desk.plans_room).merge_read(vec![member("zed", RoomRole::Viewer)], raced);
    desk.plans_room.refresh(&ana_as(RoomRole::Owner)).unwrap();
    assert!(desk.reads(), "nor then");
    // While the room moves to another relay, one missing there may not have come yet.
    let moved_from = room::MovedFrom {
        relay: "https://old.invalid".into(),
        room: "r0".into(),
        host: "host".into(),
        at: crate::chat::now_ms(),
        epoch: 0,
        told: Default::default(),
    };
    desk.plans_room.room.moved_from = Some(moved_from);
    desk.plans_room.merge(vec![member("zed", RoomRole::Viewer)]);
    assert!(!desk.reads());
    desk.plans_room.refresh(&ana_as(RoomRole::Owner)).unwrap();
    assert!(desk.reads(), "nor then");
    // The open room says who is in it, not a file that can't be read.
    let file = room::path(desk.dir(), &desk.plans);
    std::fs::write(&file, "{not json").unwrap();
    assert!(desk.reads(), "nor for its file");
    desk.plans_room.lost_track();
    assert!(!desk.reads());
    // Plans stops being shared, so Ana is in it no more.
    std::fs::remove_file(file).unwrap();
    assert!(!desk.reads());
    assert_eq!(desk.makers(), [""]);
}

#[test]
fn a_project_removed_or_moved_to_its_server_ends_its_links_on_either_side() {
    for side in ["reader", "source"] {
        let id = |desk: &Desk| match side {
            "reader" => desk.notes.clone(),
            _ => desk.plans.clone(),
        };
        let desk = Desk::new();
        desk.link("").unwrap();
        crate::project_forget::remove_unasked(&desk.rig.bridge, &id(&desk)).unwrap();
        assert!(desk.makers().is_empty() && !desk.reads(), "{side} removed");

        let desk = Desk::new();
        desk.link("").unwrap();
        let folder = desk
            .rig
            .bridge
            .store()
            .get_project(&id(&desk))
            .unwrap()
            .folder;
        let bd = Path::new(&folder).join(".beads/config.yaml");
        std::fs::create_dir_all(bd.parent().unwrap()).unwrap();
        let synced = desk.dir().join(format!("project-chat/{}.json", id(&desk)));
        // Either mark alone is a move that isn't done, which can still fail.
        write_json(&synced, &json!({})).unwrap();
        assert!(!desk.reads() && desk.makers() == [""], "{side} synced");
        std::fs::remove_file(&synced).unwrap();
        std::fs::write(bd, crate::project_tasks::LOCK).unwrap();
        assert!(!desk.reads() && desk.makers() == [""], "{side} read-only");
        let view = desk.view(&desk.notes);
        assert_eq!(view["links"][0]["paused"], "elsewhere", "{side}");
        let offers = view["offers"].as_array().unwrap().len();
        assert_eq!(offers, usize::from(side == "source"), "{side}: Launch");
        write_json(&synced, &json!({})).unwrap();
        assert!(!desk.reads() && desk.makers().is_empty(), "{side} moved");
        assert_eq!(desk.link(""), Err(Refused::No), "{side} moved");
        assert_eq!(desk.view(&desk.launch)["left_out"], "elsewhere");
    }
}

#[test]
fn a_file_that_cant_be_read_refuses_everything_and_is_left_as_it_is() {
    for (broken, text) in [
        (FILE, Some("{not json")),
        ("projects.json", Some("{not json")),
        ("projects.json", None),
    ] {
        let mut desk = Desk::new();
        desk.link("ana").unwrap();
        let grant = desk.may_read().unwrap();
        let (links, file) = (desk.saved(), desk.dir().join(broken));
        match text {
            Some(text) => std::fs::write(&file, text).unwrap(),
            None => std::fs::remove_file(&file).unwrap(),
        }
        for refused in [
            grant.answer("rowan", Kind::Task, Vec::new()).err(),
            desk.links().view(&desk.notes, "", false).err(),
            desk.links().remove(&desk.notes, "lnk_1", "Dana").err(),
            desk.set("admins").err(),
            desk.link("").err(),
            desk.may_read().err(),
        ] {
            assert_eq!(
                refused.unwrap().to_string(),
                "Yoke couldn't read this project's sharing settings, so nothing is shared.",
                "{broken}"
            );
        }
        assert_eq!(std::fs::read_to_string(&file).ok().as_deref(), text);
        if broken != FILE {
            assert_eq!(desk.saved(), links);
        }
        // A room that changes meanwhile writes nothing over it either.
        desk.plans_room.merge(ana_as(RoomRole::Lead).0);
        assert_eq!(std::fs::read_to_string(&file).ok().as_deref(), text);
    }
}

#[test]
fn an_answer_is_entered_in_the_sources_audit_log_and_names_its_items() {
    let desk = Desk::new();
    let (notes, plans) = (&desk.notes, &desk.plans);
    desk.link("").unwrap();
    for (kind, words) in [
        (Kind::Task, "tasks"),
        (Kind::Memory, "saved memories"),
        (Kind::Library, "Library items"),
    ] {
        let ids = vec!["a-1".to_string(), "a-2".to_string()];
        let answer = desk.may_read().unwrap().answer("rowan", kind, ids.clone());
        assert_eq!(answer.unwrap().ids(), ids);
        let entry = desk.audited(plans).pop().unwrap();
        let said = format!("answered a request from the outbox of Notes ({notes}) that named rowan, with {words}: a-1, a-2");
        assert_eq!(entry.action, said);
        // Not an agent of Plans, nor known to be who asked.
        assert_eq!((entry.actor.kind.as_str(), entry.agent), ("yoke", None));
    }
    for stranger in ["maple", "", "rowan\nmaple"] {
        let answer = (desk.may_read().unwrap()).answer(stranger, Kind::Task, Vec::new());
        assert_eq!(answer.err(), Some(Refused::No), "{stranger:?}");
    }
    assert_eq!(
        (desk.audited(plans).len(), desk.audited(notes).len()),
        (3, 0)
    );
}

#[test]
fn an_agent_list_that_cant_be_read_or_a_link_removed_while_it_is_gives_no_answer() {
    let desk = Desk::new();
    desk.link("").unwrap();
    let ask = || (desk.may_read()?).answer("rowan", Kind::Task, Vec::new());
    desk.rig.kitchen_cases("  status) exit 1 ;;");
    assert_eq!(ask().err(), Some(Refused::Unread));
    let file = desk.dir().join(FILE);
    let unlink = format!("  status) rm -f '{}'; exit 99 ;;", file.display());
    desk.rig.kitchen_cases(&unlink);
    assert_eq!(ask().err(), Some(Refused::No));
    assert!(!file.exists(), "it was removed on the way");
    assert!(desk.audited(&desk.plans).is_empty());
}

#[test]
fn without_its_log_entry_there_is_no_answer() {
    let desk = Desk::new();
    desk.link("").unwrap();
    let ask = || (desk.may_read()?).answer("rowan", Kind::Task, vec!["a-1".into()]);
    // A folder where the log's file goes.
    let log = audit::path(desk.dir(), &desk.plans).unwrap();
    std::fs::create_dir_all(&log).unwrap();
    assert_eq!(ask().err(), Some(Refused::Unsaved));
    std::fs::remove_dir(&log).unwrap();
    assert_eq!(ask().unwrap().ids(), ["a-1"]);
}

#[test]
fn each_change_is_in_the_history_with_its_undo_and_none_is_made_without_it() {
    let desk = Desk::new();
    let ticks = json!([{ "project": "x", "kind": "library", "id": "lib-1" }]);
    desk.write(json!({ "ticks": ticks }));
    for setting in ["owner", "owner", "admins"] {
        desk.set(setting).unwrap();
    }
    assert_eq!(desk.set("everyone"), Err(Refused::No));
    let missing = desk.links().set("NOSUCHPROJECT", "none", "Dana");
    assert_eq!(missing, Err(Refused::No));
    desk.link("").unwrap();
    let link = desk.saved()["links"][0].clone();
    let id = link["id"].as_str().unwrap();
    // It isn't a link of Launch's, so it stays.
    desk.links().remove(&desk.launch, id, "Dana").unwrap();
    assert!(desk.reads());
    desk.links().remove(&desk.plans, id, "Dana").unwrap();
    assert!(!desk.reads());
    let set = |value: &str| json!({ "project": desk.plans, "share_data": value });
    let line = |action: &str, before: &Value, after: &Value, undo: &str| {
        json!([action, before, after, undo, "Dana"])
    };
    let log = desk.log().into_iter();
    let log = log.map(|l| json!([l["action"], l["before"], l["after"], l["undo"], l["by"]]));
    assert_eq!(
        log.collect::<Vec<_>>(),
        [
            line(
                "set",
                &set("admins"),
                &set("owner"),
                "set it to admins again"
            ),
            line(
                "set",
                &set("owner"),
                &set("admins"),
                "set it to owner again"
            ),
            line("link", &Value::Null, &link, "remove the link"),
            line("unlink", &link, &Value::Null, "link the projects again"),
        ]
    );
    assert_eq!(
        desk.saved()["ticks"],
        ticks,
        "what this version doesn't read stays"
    );

    // A crash tore the last line: the next change is on one of its own.
    let torn = std::fs::read_to_string(desk.dir().join(LOG)).unwrap() + "{\"at\":1,\"b";
    std::fs::write(desk.dir().join(LOG), torn).unwrap();
    desk.set("owner").unwrap();
    let text = std::fs::read_to_string(desk.dir().join(LOG)).unwrap();
    let last: Value = serde_json::from_str(text.lines().last().unwrap()).unwrap();
    assert_eq!(last["after"], set("owner"));

    // A folder where the history goes.
    std::fs::remove_file(desk.dir().join(LOG)).unwrap();
    std::fs::create_dir(desk.dir().join(LOG)).unwrap();
    let before = desk.saved();
    assert_eq!(desk.link(""), Err(Refused::Unsaved));
    assert_eq!(desk.set("none"), Err(Refused::Unsaved));
    assert_eq!(desk.saved(), before);
}

#[test]
fn switched_off_nothing_shows_and_everything_is_refused() {
    let desk = Desk::new();
    desk.link("").unwrap();
    let file = desk.saved();
    let id = file["links"][0]["id"].as_str().unwrap();
    let mut off = desk.links();
    off.on = false;
    let view = off.view(&desk.notes, "", true).unwrap();
    assert_eq!(view.to_string(), r#"{"on":false}"#);
    let asked = |ask| (off.asked(&desk.notes, &ask, ("ana", "Ana"), |_| Ok(Vec::new()))).err();
    assert_eq!(asked(OwnerAsk::ProjectLinks), None);
    for refused in [
        asked(to_link(&desk.plans)),
        asked(OwnerAsk::UnlinkProject { id: id.into() }),
        off.set(&desk.plans, "none", "Dana").err(),
        off.add(&desk.plans, &desk.notes, "", "Dana").err(),
        off.remove(&desk.notes, id, "Dana").err(),
        off.may_read(&desk.notes, &desk.plans).err(),
    ] {
        assert_eq!(refused, Some(Refused::Off));
    }
    assert_eq!(desk.saved(), file);
}

/// The Owner's app answering for project `of`; `roster` is the relay's list of any other project.
struct App<'a> {
    links: ProjectLinks<'a>,
    of: &'a str,
    roster: Result<Vec<Member>, String>,
}

impl Sous for App<'_> {
    fn project_links(&self, ask: &OwnerAsk, by: &str, name: &str) -> Result<Value, String> {
        let done = (self.links).asked(self.of, ask, (by, name), |_| self.roster.clone());
        done.map_err(|e| e.to_string())
    }
    fn send(
        &self,
        _: &str,
        _: Option<&str>,
        _: &crate::chat::Author,
        _: Option<String>,
    ) -> Result<crate::chat::Event, Undelivered> {
        panic!("nothing is sent to an agent")
    }
    fn thread(&self) -> Result<Vec<crate::chat::Event>, String> {
        Ok(Vec::new())
    }
    fn beads(&self) -> Result<Value, String> {
        Ok(json!([]))
    }
    fn agents(&self, _: &std::collections::BTreeSet<String>) -> Result<Value, String> {
        Ok(json!({ "agents": [] }))
    }
}

/// `by` asks through `room` as their app does, sealed, with the relay listing Ana there in `role`.
fn asks(
    room: &mut HostRoom,
    app: &dyn Sous,
    role: RoomRole,
    by: &str,
    ask: OwnerAsk,
) -> Result<Value, String> {
    let hello = Frame {
        v: 1,
        kind: "hello".into(),
        from: Some("relay".into()),
        seq: Some(0),
        ..Default::default()
    };
    room.on_frame(hello, app, &ana_as(role));
    let (key, reply) = (RoomKey::decode(&room.room.key).unwrap(), RoomKey::random());
    let id = crate::store::new_id();
    let body = GuestAsk {
        ask,
        reply: reply.encode(),
    };
    let frame = Frame {
        kind: "send".into(),
        from: Some(by.into()),
        seq: Some(room.room.last_seq + 1),
        body: Some(room::guest_body(&key, "r1", &id, &json!(body))),
        v: 1,
        ..Default::default()
    };
    let out = room.on_frame(frame, app, &ana_as(role));
    let sealed = (out.into_iter().find(|f| f.kind == "ack")).and_then(|f| f.body);
    let (_, ack) = key
        .open(Sender::Host, "ack", "r1", &sealed.unwrap())
        .unwrap();
    let ack: Value = serde_json::from_slice(&ack).unwrap();
    match serde_json::from_value(ack["ack"].clone()).unwrap() {
        Ack::Answered { reply: sealed } => {
            let (_, plain) = (reply.open(Sender::Host, room::ANSWER, "r1", &sealed)).unwrap();
            match serde_json::from_slice(&plain).unwrap() {
                Answer::ProjectLinks(view) => Ok(view),
                other => panic!("{other:?}"),
            }
        }
        Ack::Refused { error } => Err(error),
        other => panic!("{other:?}"),
    }
}

/// What Ana's ask in Notes comes to, with the relay listing her in Plans as `there`.
fn ana_asks(desk: &mut Desk, there: RoomRole, ask: OwnerAsk) -> Result<Value, String> {
    let app = App {
        links: ProjectLinks::switched(&desk.rig.bridge, true),
        of: &desk.notes,
        roster: Ok(ana_as(there).0),
    };
    asks(&mut desk.notes_room, &app, RoomRole::Owner, "ana", ask)
}

fn to_link(source: &str) -> OwnerAsk {
    let source = source.into();
    OwnerAsk::LinkProject { source }
}

#[test]
fn an_admin_of_both_projects_links_lists_and_removes_through_the_owners_app() {
    let mut desk = Desk::new();
    let (notes, plans) = (desk.notes.clone(), desk.plans.clone());
    // Launch, which Ana isn't in, isn't offered, and its being elsewhere isn't said.
    let view = ana_asks(&mut desk, RoomRole::Owner, OwnerAsk::ProjectLinks).unwrap();
    let nothing = json!({ "on": true, "share_data": "admins", "may_set": false, "links": [],
        "offers": [{ "project": plans, "name": "Plans" }], "left_out": null });
    assert_eq!(view, nothing);
    let view = desk.links().view(&notes, "ana", true).unwrap();
    assert_eq!(view["left_out"], json!(null), "the Owner's to know");
    let view = ana_asks(&mut desk, RoomRole::Owner, to_link(&plans)).unwrap();
    let link = desk.saved()["links"][0].clone();
    assert_eq!([&link["by"], &link["by_name"]], ["ana", "ana"]);
    let shown = json!([{ "id": link["id"], "way": "reads", "project": plans, "name": "Plans",
        "by_name": "ana", "at": link["at"], "paused": null, "may_remove": true }]);
    assert_eq!((&view["links"], &view["offers"]), (&shown, &json!([])));
    assert!(desk.reads());
    // From the other project, whose setting has nothing to say of it.
    desk.set("none").unwrap();
    let app = App {
        links: desk.links(),
        of: &plans,
        roster: Err("not asked".into()),
    };
    let id = link["id"].as_str().unwrap().to_string();
    let mut room = open_room(&desk.rig, &plans);
    let unlink = OwnerAsk::UnlinkProject { id };
    let view = asks(&mut room, &app, RoomRole::Owner, "ana", unlink).unwrap();
    assert_eq!(view["links"], json!([]));
    assert_eq!(
        view["offers"],
        json!([{ "project": notes, "name": "Notes" }])
    );
    assert!(desk.makers().is_empty());
    assert_eq!(desk.log().last().unwrap()["by"], "ana");
    // Of a project Ana isn't an Admin of, linked by the Owner, they get the name and no id.
    let launch = desk.launch.clone();
    desk.links().add(&notes, &launch, "", "Dana").unwrap();
    desk.links().add(&launch, &notes, "", "Dana").unwrap();
    let view = ana_asks(&mut desk, RoomRole::Owner, OwnerAsk::ProjectLinks).unwrap();
    for i in [0, 1] {
        let link = &view["links"][i];
        assert_eq!([&link["name"], &link["project"]], ["Launch", ""]);
    }
    assert!(!view.to_string().contains(&launch), "{view}");
}

#[test]
fn an_ask_that_isnt_allowed_gets_one_answer_whatever_the_reason() {
    let mut desk = Desk::new();
    let (notes, plans, launch) = (desk.notes.clone(), desk.plans.clone(), desk.launch.clone());
    let (admin, lead) = (RoomRole::Owner, RoomRole::Lead);
    let refused = |desk: &mut Desk, there: RoomRole, source: &str| {
        let answer = ana_asks(desk, there, to_link(source));
        assert_eq!(
            answer,
            Err("You can't link that project.".into()),
            "{source}"
        );
        let made = std::fs::read_to_string(desk.dir().join(FILE)).unwrap_or_default();
        assert!(!made.contains("lnk_"), "{source}");
    };
    refused(&mut desk, admin, "NOSUCHPROJECT");
    // One Ana isn't in, and the project they ask in.
    refused(&mut desk, admin, &launch);
    refused(&mut desk, admin, &notes);
    // Made less in Plans since its room last heard, by the relay's word now.
    refused(&mut desk, lead, &plans);
    for setting in ["owner", "none"] {
        desk.set(setting).unwrap();
        refused(&mut desk, admin, &plans);
        let view = ana_asks(&mut desk, admin, OwnerAsk::ProjectLinks).unwrap();
        assert_eq!(view["offers"], json!([]), "{setting}: nor is it offered");
    }
    desk.set("admins").unwrap();
    // While its room isn't connected.
    desk.plans_room.lost_track();
    refused(&mut desk, admin, &plans);
    desk.plans_room = open_room(&desk.rig, &plans);

    // The relay is asked only about a project Ana is an Admin of, and when it can't say, no.
    let asked = std::cell::RefCell::new(Vec::new());
    let down = |p: &str| {
        asked.borrow_mut().push(p.to_string());
        Err("relay down".to_string())
    };
    for source in ["NOSUCHPROJECT", &launch, &plans] {
        let answer = (desk.links()).asked(&notes, &to_link(source), ("ana", "Ana"), down);
        assert_eq!(answer, Err(Refused::No), "{source}");
    }
    assert_eq!(*asked.borrow(), [plans.as_str()]);
    // Nor for another Admin's place there, nor as the Owner, who doesn't ask.
    for (by, listed) in [("ana", "bo"), ("", "")] {
        let roster = |_: &str| Ok(vec![member(listed, RoomRole::Owner)]);
        let answer = (desk.links()).asked(&notes, &to_link(&plans), (by, by), roster);
        assert_eq!(answer, Err(Refused::No), "{by:?}");
    }
}

#[test]
fn whoever_isnt_an_admin_here_now_is_refused_before_any_project_is_looked_up() {
    let desk = Desk::new();
    desk.link("").unwrap();
    let id = desk.saved()["links"][0]["id"].as_str().unwrap().to_string();
    for (by, role) in [("zed", RoomRole::Owner), ("ana", RoomRole::Lead)] {
        for ask in [
            OwnerAsk::ProjectLinks,
            to_link(&desk.plans),
            to_link("NOSUCHPROJECT"),
            OwnerAsk::UnlinkProject { id: id.clone() },
        ] {
            // The relay says so only now: the room still has Ana as an Admin.
            let mut room = open_room(&desk.rig, &desk.notes);
            let app = App {
                links: desk.links(),
                of: &desk.notes,
                roster: Ok(ana_as(RoomRole::Owner).0),
            };
            let answer = asks(&mut room, &app, role, by, ask);
            assert_eq!(answer, Err(room::OWNERS_ASK.into()), "{by} {role:?}");
        }
    }
    assert_eq!(desk.makers(), [""]);
}

#[test]
fn an_admins_unlink_does_not_wait_for_the_mac_that_runs_the_projects_agents() {
    use std::{fs, os::unix::fs::PermissionsExt};
    let mut desk = Desk::new();
    desk.link("").unwrap();
    // The agents are on another Mac, and Notes' have an answer from Plans.
    let (list, home) = (desk.dir().join("projects.json"), desk.rig.dir.path());
    let there = fs::read_to_string(&list).unwrap();
    fs::write(&list, there.replace("\"local\"", "\"box\"")).unwrap();
    let answer = home.join(format!(".yoke/outbox/{}/sent/a.md.linked", desk.notes));
    fs::create_dir_all(answer.parent().unwrap()).unwrap();
    let words = format!("<!-- yoke:linked-read {} -->\n", desk.plans);
    fs::write(&answer, words).unwrap();
    // That Mac takes the connection, and answers only once told to or after 5 seconds.
    let (ssh, go, answered) = (home.join("ssh"), home.join("go"), home.join("answered"));
    let script = "#!/bin/sh\ncd \"${0%/*}\"; n=0\nwhile [ ! -e go ] && [ $n -lt 100 ]; do sleep 0.05; n=$((n+1)); done\nHOME=$PWD sh; touch answered\n";
    fs::write(&ssh, script).unwrap();
    fs::set_permissions(&ssh, fs::Permissions::from_mode(0o755)).unwrap();

    let id = desk.saved()["links"][0]["id"].as_str().unwrap().to_string();
    let threads = crate::chat::Threads::new(desk.dir());
    let Rig {
        bridge, dir: _dir, ..
    } = desk.rig;
    let bridge = Arc::new(bridge);
    let app = room::AppSous {
        bridge: &bridge,
        threads: &threads,
        project: desk.notes.clone(),
        tickets: Default::default(),
        read: Default::default(),
        shared: Some(Arc::clone(&bridge)),
    };
    let unlink = OwnerAsk::UnlinkProject { id };
    let view = asks(&mut desk.notes_room, &app, RoomRole::Owner, "ana", unlink).unwrap();
    assert!(!answered.exists(), "the room waited for that Mac");
    assert_eq!(view["links"], json!([]));
    assert!(answer.exists());
    fs::write(&go, "").unwrap();
    for _ in (0..400).take_while(|_| !answered.exists()) {
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    assert!(!answer.exists(), "the answer was left with the agents");
}
