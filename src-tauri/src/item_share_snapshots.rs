//! Selected item text and the host's refresh loop for live shares.

use crate::beads::{self, Bead};
use crate::bridge::KitchenBridge;
use crate::item_shares::{Kind, Shares, Snapshot, Target};
use crate::rooms::Rooms;
use crate::stop::{self, Halt};
use regex::Regex;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

fn shared_text(text: &str) -> String {
    static MARKERS: OnceLock<Regex> = OnceLock::new();
    static ATTACHMENTS: OnceLock<Regex> = OnceLock::new();
    static MEDIA: OnceLock<Regex> = OnceLock::new();

    let markers = MARKERS.get_or_init(|| Regex::new(r"(?s)<!--\s*yoke:.*?(?:-->|\z)").unwrap());
    let attachments = ATTACHMENTS.get_or_init(|| {
        Regex::new(r"(?m)(?:\A|\r?\n\r?\n)Attached:\r?\n(?:- /[^\r\n]+\s*)+(?:!\[[^\r\n]*\]\((?:data:image/|yoke-image:)[^\r\n]*\)\s*)*\z").unwrap()
    });
    let media = MEDIA.get_or_init(|| {
        Regex::new(r"(?i)!\[[^\]\r\n]*\]\((?:yoke-image:|data:)[^()\s]+\)|\b(?:yoke-image:|data:[^,\s]*;base64,)[^\s)]+")
            .unwrap()
    });
    let text = markers.replace_all(text, "");
    let text = attachments.replace(&text, "\n\n[Attachment omitted]");
    let text = crate::chat::text_with_image_notice(&text, "[Image omitted]");
    media.replace_all(&text, "[Image omitted]").trim().into()
}

/// The clicked row already resolved which turn or reply was displayed. Freeze just that text.
pub fn message_snapshot(target: &Target, title: String, text: String) -> Result<Snapshot, String> {
    if !matches!(target.kind, Kind::Message) || target.id.is_empty() {
        return Err("Choose a chat message to share.".into());
    }
    Ok(Snapshot {
        kind: target.kind,
        id: target.id.clone(),
        title: shared_text(&title),
        text: shared_text(&text),
        who: Vec::new(),
    })
}

fn project_beads(bridge: &KitchenBridge, project: &str) -> Result<Vec<Bead>, String> {
    let project = bridge
        .store()
        .get_project(project)
        .map_err(|e| e.to_string())?;
    beads::list(bridge, &project).map_err(|e| e.to_string())
}

pub fn task_snapshot(
    bridge: &KitchenBridge,
    project: &str,
    target: &Target,
) -> Result<Snapshot, String> {
    snapshot_from_beads(&project_beads(bridge, project)?, target)
        .ok_or_else(|| "The selected task or epic could not be found in this project.".into())
}

fn snapshot_from_beads(beads: &[Bead], target: &Target) -> Option<Snapshot> {
    let bead = beads.iter().find(|bead| {
        bead.id == target.id
            && match target.kind {
                Kind::Message => false,
                Kind::Task => bead.issue_type != "epic",
                Kind::Epic => bead.issue_type == "epic",
            }
    })?;
    let status = match bead.status.as_str() {
        "open" => "Open",
        "in_progress" => "In progress",
        "blocked" => "Blocked",
        "deferred" => "Deferred",
        "closed" => "Done",
        _ => "",
    };
    let description = shared_text(&bead.description);
    let text = match (status.is_empty(), description.is_empty()) {
        (true, _) => description,
        (false, true) => status.into(),
        (false, false) => format!("{status}\n\n{description}"),
    };
    Some(Snapshot {
        kind: target.kind,
        id: target.id.clone(),
        title: shared_text(&bead.title),
        text,
        who: Vec::new(),
    })
}

const EVERY: Duration = Duration::from_secs(20);

struct Publisher {
    shares: Arc<Shares>,
    rooms: Arc<Rooms>,
    bridge: Arc<KitchenBridge>,
    may_publish: Arc<dyn Fn() -> bool + Send + Sync>,
    /// A timed-out Stop can leave a pass inside a tracker read or HTTP call. Its successor waits
    /// to make a pass until that one leaves, even if Resume timed out waiting for the thread.
    publishing: Mutex<()>,
}

impl Publisher {
    fn tick(&self, may_send: &dyn Fn() -> bool) {
        let Ok(_publishing) = self.publishing.try_lock() else {
            return;
        };
        if !may_send() {
            return;
        }
        let Ok(live) = self.shares.live_items() else {
            return;
        };
        let mut projects: BTreeMap<String, Vec<Target>> = BTreeMap::new();
        for (project, target) in live {
            if !matches!(target.kind, Kind::Message) {
                projects.entry(project).or_default().push(target);
            }
        }
        for (project, targets) in projects {
            if !may_send() {
                return;
            }
            let Ok(beads) = project_beads(&self.bridge, &project) else {
                continue;
            };
            let mut snapshots = targets
                .into_iter()
                .filter_map(|target| {
                    snapshot_from_beads(&beads, &target).map(|snapshot| (target, snapshot))
                })
                .peekable();
            if snapshots.peek().is_none() || !may_send() {
                continue;
            }
            // An item-only room may never have a websocket, and refreshing must never create one.
            let rooms: Vec<_> = self
                .rooms
                .item_share_room(&project, false, may_send)
                .ok()
                .flatten()
                .into_iter()
                .chain(self.rooms.earlier_item_share_room(&project))
                .collect();
            for (target, snapshot) in snapshots {
                for (room, api) in &rooms {
                    if !may_send() {
                        return;
                    }
                    // `Shares` compares against the last confirmed plaintext before making a
                    // request. Failure keeps that value so a later pass can retry the snapshot.
                    let _ = self
                        .shares
                        .refresh(&project, &target, &snapshot, room, api, may_send);
                }
            }
        }
    }
}

#[derive(Default)]
struct Worker {
    halted: bool,
    cancel: Option<Arc<AtomicBool>>,
}

pub struct Refresh {
    publisher: Arc<Publisher>,
    worker: Mutex<Worker>,
    loops: Mutex<Vec<JoinHandle<()>>>,
}

impl Refresh {
    pub fn new(
        shares: Arc<Shares>,
        rooms: Arc<Rooms>,
        bridge: Arc<KitchenBridge>,
        may_publish: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> Arc<Self> {
        Arc::new(Self {
            publisher: Arc::new(Publisher {
                shares,
                rooms,
                bridge,
                may_publish,
                publishing: Mutex::new(()),
            }),
            worker: Mutex::default(),
            loops: Mutex::default(),
        })
    }

    pub fn start(&self) {
        let mut worker = self.worker.lock().unwrap_or_else(|e| e.into_inner());
        if worker.halted || worker.cancel.is_some() {
            return;
        }
        let cancel = Arc::new(AtomicBool::new(false));
        worker.cancel = Some(Arc::clone(&cancel));
        let publisher = Arc::clone(&self.publisher);
        stop::keep(
            &self.loops,
            stop::spawn("item-shares", move || {
                let stopped = || cancel.load(Ordering::SeqCst);
                let may_send = || !stopped() && (publisher.may_publish)();
                while !stopped() {
                    publisher.tick(&may_send);
                    let until = Instant::now() + EVERY;
                    while !stopped() && Instant::now() < until {
                        std::thread::sleep(Duration::from_millis(100));
                    }
                }
            }),
        );
    }
}

impl Halt for Refresh {
    fn halt(&self) {
        let mut worker = self.worker.lock().unwrap_or_else(|e| e.into_inner());
        worker.halted = true;
        if let Some(cancel) = worker.cancel.take() {
            cancel.store(true, Ordering::SeqCst);
        }
    }

    fn settle(&self) {
        stop::wait_ended(&self.loops, stop::SETTLE_LIMIT);
    }

    fn resume(&self) {
        self.worker.lock().unwrap_or_else(|e| e.into_inner()).halted = false;
        self.start();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_live_snapshot_has_only_the_exact_selected_bead() {
        let beads: Vec<Bead> = serde_json::from_value(serde_json::json!([
            {"id":"team-1", "title":"Epic", "issue_type":"epic", "status":"open", "description":"Overview"},
            {"id":"team-1.1", "title":"Only this task", "issue_type":"task", "status":"blocked", "description":"A detail", "assignee":"private teammate", "comments":["private comment"]},
            {"id":"team-1.2", "title":"Another task", "description":"private sibling"},
        ])).unwrap();
        let task = Target {
            kind: Kind::Task,
            id: "team-1.1".into(),
        };
        let snapshot = snapshot_from_beads(&beads, &task).unwrap();
        assert_eq!(snapshot.title, "Only this task");
        assert_eq!(snapshot.text, "Blocked\n\nA detail");
        let epic = Target {
            kind: Kind::Epic,
            id: "team-1".into(),
        };
        assert_eq!(
            snapshot_from_beads(&beads, &epic).unwrap().text,
            "Open\n\nOverview"
        );
        let wrong_kind = Target {
            kind: Kind::Epic,
            id: "team-1.1".into(),
        };
        assert!(snapshot_from_beads(&beads, &wrong_kind).is_none());
        let prefix = Target {
            kind: Kind::Task,
            id: "team-1.".into(),
        };
        assert!(snapshot_from_beads(&beads, &prefix).is_none());
    }

    #[test]
    fn a_frozen_reply_omits_local_media_and_hidden_metadata() {
        let target = Target {
            kind: Kind::Message,
            id: "turn#2".into(),
        };
        let snapshot = message_snapshot(&target, "Reply".into(),
            "This reply only. <!-- yoke:needs-answer -->\n\n![private name](yoke-image:ABC.12.0.32)\n\nAttached:\n- /Users/test/file with spaces.txt\n\n![private name](data:image/png;base64,YWJj)".into(),
        ).unwrap();
        assert_eq!(snapshot.id, "turn#2");
        assert_eq!(
            snapshot.text,
            "This reply only. \n\n[Image omitted]\n\n[Attachment omitted]"
        );
    }

    #[test]
    fn a_text_share_keeps_typed_links_and_paths_but_drops_unclosed_ticket_blocks() {
        let text = "Read https://example.test/guide and /tmp/private.txt.\n\n<!-- yoke:ticket\nInternal context";
        assert_eq!(
            shared_text(text),
            "Read https://example.test/guide and /tmp/private.txt."
        );
    }
}
