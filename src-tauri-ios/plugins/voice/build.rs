// Called by the page, and handled by the Swift side.
const COMMANDS: &[&str] = &["start", "stop", "cancel", "speak", "hush"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).ios_path("ios").build();
}
