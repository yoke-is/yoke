//! Counts the questions agents asked in a shared project's chat, whom each would go to if it went
//! to one person, and how long each waited (`question_count.rs`). For the Owner's Mac. Read-only,
//! and prints counts only: no names, titles or words. It refuses a project on another Mac, or one
//! whose tasks aren't in its own folder here.
//!
//! Usage: yoke-questions --project NAME [--days N]

use yoke_lib::chat::{now_ms, Threads};
use yoke_lib::question_count::{count, read_local, Look};
use yoke_lib::room::HostRoom;
use yoke_lib::store::Store;
use yoke_lib::{accountable, channels, stop};

const USAGE: &str = "usage: yoke-questions --project NAME [--days N]";

fn main() {
    let (mut name, mut days) = (None, 30);
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--project" => name = args.next(),
            "--days" => {
                days = (args.next())
                    .and_then(|d| d.parse::<u32>().ok())
                    .filter(|d| *d > 0)
                    .unwrap_or_else(|| fail(&USAGE))
            }
            _ => fail(&USAGE),
        }
    }
    let name = name.unwrap_or_else(|| fail(&USAGE));

    let store = Store::new(Store::app_dir());
    if stop::is_saved(store.dir()).unwrap_or_else(|e| fail(&e)) {
        fail(&"Everything is stopped: Resume in Yoke before reading the project's tasks.");
    }
    let dir = store.dir().to_path_buf();
    let project = (store.load_projects())
        .unwrap_or_else(|e| fail(&e))
        .unwrap_or_default()
        .into_iter()
        .find(|p| p.name == name)
        .unwrap_or_else(|| fail(&"no project of that name on this Mac"));
    let room = (HostRoom::load(&dir, &project.id).unwrap_or_else(|e| fail(&e)))
        .unwrap_or_else(|| fail(&"that project isn't shared, so every question is the Owner's"))
        .room;
    let view = channels::view(&dir, &project.id).unwrap_or_else(|e| fail(&e));
    if view.moved {
        fail(&"that project's chat is on its project server, which this doesn't read");
    }
    let events = (Threads::new(&dir).load(&project.id)).unwrap_or_else(|e| fail(&e));
    let written = (channels::written_unsaved(&dir, &project.id))
        .unwrap_or_else(|e| fail(&e))
        .through(&view, &events);
    let chosen = accountable::saved(&dir, &project.id).unwrap_or_else(|e| fail(&e));
    let local = read_local(store, &project).unwrap_or_else(|e| fail(&e));
    let reachable = local.reachable.unwrap_or_else(|| {
        eprintln!("yoke-questions: couldn't read the project's agents, so each counts as retired");
        Default::default()
    });
    let look = Look {
        events: &events,
        beads: &local.beads,
        chosen: &chosen,
        host: &local.host,
        members: &room.members,
        member_names: &room.member_names,
        view: &view,
        written: &written,
        reachable: &reachable,
    };
    print!("{}", count(&look, now_ms(), days).text());
}

fn fail(why: &dyn std::fmt::Display) -> ! {
    eprintln!("yoke-questions: {why}");
    std::process::exit(2)
}
