use crate::device::numbers::RoomNumbers;
use crate::device::{DeviceKey, Vault};
use crate::room::key_change::tests::{keys, room, two_waiting, Kc, Relay, ANN, BO};
use crate::room::HostKeys;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// A Keychain item that can be locked, or refuse a write.
#[derive(Clone, Default)]
struct Moody {
    kc: Kc,
    locked: Arc<AtomicBool>,
    full: Arc<AtomicBool>,
}

impl Vault for Moody {
    fn get(&self) -> Result<Option<Vec<u8>>, String> {
        if self.locked.load(Ordering::SeqCst) {
            return Err("Keychain read failed (-25308)".into());
        }
        self.kc.get()
    }
    fn set(&self, b: &[u8]) -> Result<(), String> {
        if self.full.load(Ordering::SeqCst) {
            return Err("Keychain write failed (-61)".into());
        }
        self.kc.set(b)
    }
}

fn moody(m: &Moody) -> Arc<HostKeys> {
    Arc::new(HostKeys {
        key: DeviceKey::random(),
        numbers: RoomNumbers::new(Box::new(m.clone())),
    })
}

#[test]
fn a_locked_keychain_stops_the_room_until_it_is_unlocked() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let m = Moody::default();
    let mut h = room(d.path(), &relay);
    m.locked.store(true, Ordering::SeqCst);
    h.use_device_keys(moody(&m), 1);
    let unlock = Some("Unlock your Keychain to keep sharing this project");
    assert_eq!((h.halted(), h.key_state().stop_only), (unlock, false));
    assert!(!h.tend_key(&relay), "still locked: nothing new to show");
    assert_eq!(h.halted(), unlock);
    assert!(relay.epochs.borrow().is_empty());
    m.locked.store(false, Ordering::SeqCst);
    assert!(h.tend_key(&relay));
    assert_eq!(h.halted(), None);
    assert_eq!(relay.epochs.borrow().len(), 1, "and its key change goes on");
    assert!(!h.key_state().changing);
    assert!(!h.tend_key(&relay), "nothing left to do");
}

#[test]
fn try_again_goes_on_with_a_key_change_that_stopped() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let mut h = room(d.path(), &relay);
    h.use_device_keys(keys(&Kc::default(), &Kc::default()), 1);
    relay.no_epoch.set(true);
    assert!(h.tend_key(&relay));
    let s = h.key_state();
    assert_eq!(
        (s.changing, s.failed.as_deref()),
        (true, Some("relay down"))
    );
    relay.no_epoch.set(false);
    h.retry_key(&relay);
    let s = h.key_state();
    assert_eq!((s.changing, s.failed), (false, None));
    assert_eq!(s.without_device, vec![ANN, BO]);
}

#[test]
fn try_again_sends_a_devices_countersignature_the_relay_refused() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let (mut h, ann, _) = two_waiting(d.path(), &relay, &dev, &kc);
    kc.1.store(false, Ordering::SeqCst);
    relay.no_chain.set(true);
    h.revoke(BO, &relay).unwrap();
    assert!(relay.chain.borrow().is_empty());
    relay.no_chain.set(false);
    h.retry_key(&relay);
    let sent: Vec<_> = (relay.chain.borrow().iter())
        .map(|c| c.body.added().unwrap())
        .collect();
    assert_eq!(sent, [(ANN.to_string(), ann.id())]);
    let epochs = relay.epochs.borrow().len();
    h.retry_key(&relay);
    assert_eq!(relay.chain.borrow().len(), 1, "sent once");
    assert_eq!(relay.epochs.borrow().len(), epochs, "with no new key");
}

#[test]
fn a_keychain_that_missed_a_change_says_so_until_try_again_writes_it() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let m = Moody::default();
    let mut h = room(d.path(), &relay);
    h.use_device_keys(moody(&m), 1);
    h.tend_key(&relay);
    assert_eq!(h.key_state().keychain, None);
    m.full.store(true, Ordering::SeqCst);
    h.revoke(BO, &relay).unwrap();
    // The removal and its key change went ahead all the same.
    assert_eq!(relay.epochs.borrow().len(), 2);
    let said = Some("Couldn't save this change to the Keychain");
    assert_eq!(h.key_state().keychain, said);
    m.full.store(false, Ordering::SeqCst);
    assert!(!h.tend_key(&relay), "the minute isn't up");
    assert_eq!(h.key_state().keychain, said);
    h.retry_key(&relay);
    assert_eq!(h.key_state().keychain, None);
}

#[test]
fn a_deleted_room_enters_its_held_messages_as_withdrawn_and_goes() {
    let d = tempfile::tempdir().unwrap();
    let mut h = room(d.path(), &Relay::default());
    let held = serde_json::json!({"member": ANN, "id": "m1", "text": "hi", "logged": true});
    h.room.held.push(serde_json::from_value(held).unwrap());
    h.deleted().unwrap();
    assert!(h.is_closed());
    assert!(!crate::room::path(d.path(), "P").exists());
    let log = crate::audit::read(d.path(), "P").unwrap();
    let said = serde_json::to_string(&log).unwrap();
    assert!(said.contains("removed Ann from the project"), "{said}");
}
