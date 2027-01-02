//! Who can read each channel of a project and which agents it holds, compared each time a session
//! is about to be used. A session knows what its channel's readers could see when it began, so
//! any change moves the channel's epoch, which ends it (`super::session::Bound`).

use std::collections::{BTreeMap, BTreeSet};
use std::io;
use std::path::Path;
use std::sync::Mutex;

use super::scope::Epochs;
use crate::channels::{self, Channel};
use crate::front_facts::{room_of, RoomFacts};

#[derive(Debug, Clone, PartialEq, Eq)]
struct Access {
    agents: Option<Vec<String>>,
    /// The people it is for, by member id; none for a public one.
    chosen: Option<BTreeSet<String>>,
    listed: BTreeSet<String>,
    let_in: BTreeSet<String>,
}

impl Access {
    fn of(channel: &Channel, room: Option<&RoomFacts>) -> Access {
        // A private channel's own list says who reads it, whoever else joins the project.
        let of_room = |ids: fn(&RoomFacts) -> &BTreeSet<String>| match (&channel.people, room) {
            (None, Some(room)) => ids(room).clone(),
            _ => BTreeSet::new(),
        };
        Access {
            agents: channel.agents.clone(),
            chosen: (channel.people.as_ref()).map(|p| p.iter().cloned().collect()),
            listed: of_room(|r| &r.listed),
            let_in: of_room(|r| &r.let_in),
        }
    }
}

/// Each channel's access as last seen, by project and channel. It starts empty: no session is
/// older than the app's run.
#[derive(Default)]
pub struct Readers(Mutex<BTreeMap<(String, String), Access>>);

impl Readers {
    /// `project`'s epochs, once whatever changed since the last look is in them.
    pub fn epochs(&self, dir: &Path, project: &str) -> io::Result<Epochs> {
        let view = channels::view(dir, project).map_err(|e| io::Error::other(e.to_string()))?;
        let room = room_of(dir, project).map_err(io::Error::other)?;
        let mut seen = self.0.lock().unwrap_or_else(|e| e.into_inner());
        for channel in &view.channels {
            let now = Access::of(channel, room.as_deref());
            let key = (project.to_string(), channel.id.clone());
            if seen.get(&key).is_some_and(|was| *was != now) {
                Epochs::channel_changed(dir, project, &channel.id)?;
            }
            seen.insert(key, now);
        }
        Epochs::load(dir, project)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::channels::GENERAL;
    use crate::front_facts::note_room;
    use crate::instant::scope::Writer;

    #[test]
    fn someone_listed_let_in_or_gone_moves_a_public_channel_and_no_look_without_a_change_does() {
        let dir = tempfile::tempdir().unwrap();
        let file = crate::room::path(dir.path(), "p1");
        let readers = Readers::default();
        let now = || {
            let epochs = readers.epochs(dir.path(), "p1").unwrap();
            epochs.now(&Writer::Host, GENERAL).channel
        };
        let room = |listed: &[&str], let_in: &[&str]| {
            let set = |ids: &[&str]| ids.iter().map(|s| s.to_string()).collect();
            let facts = RoomFacts {
                listed: set(listed),
                let_in: set(let_in),
                ..Default::default()
            };
            note_room(&file, Some(facts));
        };
        assert_eq!((now(), now()), (0, 0));
        room(&["m7"], &[]);
        assert_eq!((now(), now()), (1, 1));
        room(&["m7"], &["m7"]);
        assert_eq!((now(), now()), (2, 2));
        room(&[], &[]);
        assert_eq!((now(), now()), (3, 3));
        note_room(&file, None);
    }

    #[test]
    fn a_channel_s_own_people_and_agents_decide_a_private_one() {
        let channel = |agents: Option<&[&str]>, people: Option<&[&str]>| {
            let list = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
            Channel {
                id: "c1".into(),
                name: "Launch".into(),
                at: 1,
                agents: agents.map(list),
                people: people.map(list),
                joined: None,
                addressed: None,
            }
        };
        let room = |id: &str| RoomFacts {
            let_in: [id.to_string()].into(),
            ..Default::default()
        };
        let (one, other) = (room("m7"), room("m8"));
        let of = |c: &Channel, r| Access::of(c, Some(r));
        let private = channel(None, Some(&["m7"]));
        assert_eq!(of(&private, &one), of(&private, &other));
        assert_ne!(of(&private, &one), of(&channel(None, Some(&["m8"])), &one));
        assert_ne!(of(&private, &one), of(&channel(None, None), &one));
        let few = channel(Some(&["eng1"]), Some(&["m7"]));
        assert_ne!(of(&private, &one), of(&few, &one));
    }
}
