//! A short video for the phone's chat: recorded with the camera or picked from the photo library,
//! then made small enough to send, all on the phone (`ios/Sources/ClipPlugin.swift`). The page calls
//! the Swift side directly; anywhere but on an iPhone its commands don't exist.

use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_yoke_clip);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::<R>::new("yoke-clip")
        .setup(|_app, api| {
            #[cfg(target_os = "ios")]
            api.register_ios_plugin(init_plugin_yoke_clip)?;
            #[cfg(not(target_os = "ios"))]
            let _ = api;
            Ok(())
        })
        .build()
}
