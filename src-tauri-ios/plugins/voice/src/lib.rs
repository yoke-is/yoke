//! Talking in the phone's chat: what the person says as words, voice notes, and replies read aloud,
//! all by iOS on the phone itself (`ios/Sources/VoicePlugin.swift`). The page calls the Swift side
//! directly; anywhere but on an iPhone its commands don't exist.

use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_yoke_voice);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::<R>::new("yoke-voice")
        .setup(|_app, api| {
            #[cfg(target_os = "ios")]
            api.register_ios_plugin(init_plugin_yoke_voice)?;
            #[cfg(not(target_os = "ios"))]
            let _ = api;
            Ok(())
        })
        .build()
}
