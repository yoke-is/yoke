//! Yoke for iPhone. The phone is a thin remote: it shows what the paired Mac
//! sends and asks the Mac to act; it never runs agents itself.

mod pairing;
mod store;

use serde::Serialize;
use store::Secret;

/// The app's pairing store.
struct Pairing(Box<dyn Secret>);

/// What the page is told about the pairing. Never the key.
#[derive(Debug, PartialEq, Serialize)]
struct PairedView {
    relay: String,
    mac: Option<String>,
}

fn view(p: &pairing::Paired) -> PairedView {
    PairedView {
        relay: p.relay.clone(),
        mac: p.mac.clone(),
    }
}

/// Pair with the Mac whose code was scanned. An existing pairing is only
/// replaced after Unpair, so a stray code can't move the phone to another room.
fn pair_with(s: &dyn Secret, link: &str) -> Result<PairedView, String> {
    let p = pairing::parse(link)?;
    // A Keychain that can't be read refuses; only a saved pairing that can't be decoded is replaced.
    if store::load(s)
        .or_else(|e| s.get().map(|_| None).map_err(|_| e))?
        .is_some()
    {
        return Err("This phone is already paired. Unpair it first.".into());
    }
    store::save(s, &p)?;
    Ok(view(&p))
}

#[tauri::command]
fn pair(link: String, s: tauri::State<'_, Pairing>) -> Result<PairedView, String> {
    pair_with(s.0.as_ref(), &link)
}

#[tauri::command]
fn paired(s: tauri::State<'_, Pairing>) -> Result<Option<PairedView>, String> {
    Ok(store::load(s.0.as_ref())?.as_ref().map(view))
}

#[tauri::command]
fn unpair(s: tauri::State<'_, Pairing>) -> Result<(), String> {
    store::forget(s.0.as_ref())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(mobile)]
    let builder = builder.plugin(tauri_plugin_barcode_scanner::init());
    builder
        .manage(Pairing(Box::new(store::Keychain {
            service: "is.yoke.ios",
            account: "pairing",
        })))
        .invoke_handler(tauri::generate_handler![pair, paired, unpair])
        .run(tauri::generate_context!())
        .expect("error while running Yoke");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_keeps_the_key_and_tells_the_page_only_the_relay() {
        let s = store::fake::Memory::default();
        let link = "yoke://pair/r1#k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8&r=https://relay-staging.yoke.is";
        let v = pair_with(&s, link).unwrap();
        assert_eq!(
            serde_json::to_value(&v).unwrap(),
            serde_json::json!({"relay": "https://relay-staging.yoke.is", "mac": null})
        );
        assert_eq!(store::load(&s).unwrap().unwrap().room, "r1");
        assert!(pair_with(&s, "yoke://pair/other").is_err());
        let other = link.replace("pair/r1", "pair/r2");
        assert!(pair_with(&s, &other)
            .unwrap_err()
            .contains("Unpair it first"));
        assert_eq!(
            store::load(&s).unwrap().unwrap().room,
            "r1",
            "neither a bad code nor another Mac's replaces the pairing"
        );
        store::forget(&s).unwrap();
        assert!(pair_with(&s, &other).is_ok());
        s.set(b"not json").unwrap();
        assert!(pair_with(&s, link).is_ok(), "a damaged pairing is replaced");
    }

    /// A Keychain that can't be read: reads fail, writes land.
    struct Locked(store::fake::Memory);

    impl Secret for Locked {
        fn get(&self) -> Result<Option<Vec<u8>>, String> {
            Err("The Keychain couldn't be read.".into())
        }
        fn set(&self, value: &[u8]) -> Result<(), String> {
            self.0.set(value)
        }
        fn delete(&self) -> Result<(), String> {
            self.0.delete()
        }
    }

    #[test]
    fn a_keychain_that_cant_be_read_refuses_to_pair() {
        let s = Locked(store::fake::Memory::default());
        let link = "yoke://pair/r2#k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8&r=https://yoke.is";
        assert_eq!(
            pair_with(&s, link),
            Err("The Keychain couldn't be read.".into())
        );
        assert!(s.0 .0.lock().unwrap().is_none(), "nothing was written");
    }
}
