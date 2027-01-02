//! Reads each project's outbox from the app when the window hasn't. macOS slows a hidden window's
//! timers, and gives its page little processor time on a busy Mac, so what agents post would wait
//! until someone looks at Yoke.

use crate::bridge::KitchenBridge;
use crate::chat::Threads;
use crate::project_links::ProjectLinks;
use std::time::Duration;

/// How often to look for an outbox the window left unread.
pub const EVERY: Duration = Duration::from_secs(5);

/// How long an outbox goes unread before the app reads it. Longer than the window's own timer
/// (`OUTBOX_MS` in `src/chat.ts`), so a window that keeps up is the only reader.
pub const LATE: Duration = Duration::from_secs(20);

type Ask = Box<dyn Fn() -> bool + Send + Sync>;

/// What may leave an outbox now. Ordinary posts are recorded either way; what starts work (a
/// handoff, an agent's request) goes only while the gate is open.
pub struct Gate {
    stopped: Ask,
    may_hand_off: Ask,
}

impl Gate {
    pub fn new(
        stopped: impl Fn() -> bool + Send + Sync + 'static,
        may_hand_off: impl Fn() -> bool + Send + Sync + 'static,
    ) -> Self {
        Gate {
            stopped: Box::new(stopped),
            may_hand_off: Box::new(may_hand_off),
        }
    }

    /// Whether an automatic review is holding the project's handoffs.
    pub fn held(&self) -> bool {
        !(self.may_hand_off)()
    }

    /// Asked again right before each send: a Stop or a review can start during a read.
    pub fn open(&self) -> bool {
        !(self.stopped)() && !self.held()
    }
}

/// Call `read` with each project this Mac hosts whose outbox was last read `late` ago or longer, and
/// 15 times less often with each one that is gone but left answers from linked projects to delete.
/// `read` starts the read and returns, so one slow Mac doesn't hold up the other projects.
pub fn tick(
    bridge: &KitchenBridge,
    threads: &Threads,
    late: Duration,
    hosts: &dyn Fn(&str) -> bool,
    read: &dyn Fn(String),
) -> crate::bridge::Result<()> {
    let all = bridge.store().load_projects()?.unwrap_or_default();
    for id in ProjectLinks::new(bridge).left(&all).into_keys() {
        if threads.outbox_late(&id, late * 15) {
            read(id);
        }
    }
    for p in all {
        if hosts(&p.id) && threads.outbox_late(&p.id, late) {
            read(p.id);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use std::fs;

    const NOW: Duration = Duration::ZERO;
    const HOUR: Duration = Duration::from_secs(3600);

    fn late(rig: &Rig, t: &Threads, after: Duration, hosts: bool) -> Vec<String> {
        let found = std::cell::RefCell::new(Vec::new());
        tick(&rig.bridge, t, after, &|_| hosts, &|id| {
            found.borrow_mut().push(id)
        })
        .unwrap();
        found.into_inner()
    }

    #[test]
    fn a_post_goes_out_when_the_window_never_reads_the_outbox() {
        let rig = Rig::new();
        let p = rig.project("box", "k", "/");
        let t = Threads::new(rig.bridge.store().dir());
        let outbox = rig.dir.path().join(".yoke/outbox").join(&p.id);
        fs::create_dir_all(&outbox).unwrap();
        fs::write(outbox.join("note.md"), "Done.").unwrap();
        tick(&rig.bridge, &t, NOW, &|_| true, &|id| {
            assert!(t.read_outbox(&rig.bridge, &id, false, &|| true).is_empty());
        })
        .unwrap();
        assert!(outbox.join("sent/note.md").exists());
        let events = t.load(&p.id).unwrap();
        assert!(
            matches!(&events[..], [crate::chat::Event::Posted { text, .. }] if text == "Done."),
            "{events:?}"
        );
    }

    #[test]
    fn an_outbox_the_window_just_read_is_left_to_it() {
        let rig = Rig::new();
        let p = rig.project("box", "k", "/");
        let t = Threads::new(rig.bridge.store().dir());
        // Never read: the wait starts now, so a launching window goes first.
        assert!(late(&rig, &t, HOUR, true).is_empty());
        t.outbox_while(&rig.bridge, &p.id, &|| true).unwrap();
        assert!(late(&rig, &t, HOUR, true).is_empty());
        assert_eq!(late(&rig, &t, NOW, true), [p.id]);
    }

    #[test]
    fn an_outbox_being_read_is_not_late() {
        let rig = Rig::new();
        let p = rig.project("box", "k", "/");
        let t = Threads::new(rig.bridge.store().dir());
        let outbox = rig.dir.path().join(".yoke/outbox").join(&p.id);
        fs::create_dir_all(&outbox).unwrap();
        fs::write(
            outbox.join("ask.md"),
            "<!-- yoke:plow cedar -->\nLook into it.",
        )
        .unwrap();
        let during = std::cell::RefCell::new(None);
        t.read_outbox(&rig.bridge, &p.id, false, &|| {
            during.replace(Some(late(&rig, &t, NOW, true)));
            false
        });
        assert_eq!(during.into_inner(), Some(Vec::new()));
        assert_eq!(late(&rig, &t, NOW, true), [p.id]);
    }

    #[test]
    fn a_handoff_waits_for_stop_and_reviews_while_posts_are_recorded() {
        for (stopped, reviewing, note) in [(true, false, false), (false, true, true)] {
            let rig = Rig::new();
            let p = rig.project("box", "k", "/");
            let t = Threads::new(rig.bridge.store().dir());
            let outbox = rig.dir.path().join(".yoke/outbox").join(&p.id);
            fs::create_dir_all(&outbox).unwrap();
            fs::write(outbox.join("note.md"), "Done.").unwrap();
            fs::write(
                outbox.join("ask.md"),
                "<!-- yoke:plow cedar -->\nLook into it.",
            )
            .unwrap();
            let gate = Gate::new(move || stopped, move || !reviewing);
            t.read_outbox(&rig.bridge, &p.id, gate.held(), &|| gate.open());
            assert!(outbox.join("sent/note.md").exists());
            assert!(outbox.join("claimed/ask.md").exists());
            let events = t.load(&p.id).unwrap();
            let held = events.iter().any(|e| {
                matches!(e, crate::chat::Event::Bot { text, .. } if text.starts_with("Held: an automatic review"))
            });
            assert_eq!(held, note, "{events:?}");
        }
        assert!(Gate::new(|| false, || true).open());
    }

    #[test]
    fn a_project_on_someone_elses_mac_is_not_read() {
        let rig = Rig::new();
        rig.project("box", "k", "/");
        let t = Threads::new(rig.bridge.store().dir());
        assert!(late(&rig, &t, NOW, false).is_empty());
    }
}
