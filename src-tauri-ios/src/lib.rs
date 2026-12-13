//! Yoke for iPhone. The phone is a thin remote: it shows what the paired Mac
//! sends and asks the Mac to act; it never runs agents itself.

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running Yoke");
}
