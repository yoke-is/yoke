//! APNs permission and registration. Tokens return only to the Rust app, never the page.
use tauri::{
    plugin::{Builder, TauriPlugin},
    Manager, Runtime,
};
#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_yoke_push);

#[derive(serde::Deserialize)]
pub struct Registration {
    pub token: String,
    pub name: String,
    pub env: String,
}

pub struct Push<R: Runtime> {
    #[cfg(target_os = "ios")]
    handle: tauri::plugin::PluginHandle<R>,
    _runtime: std::marker::PhantomData<fn() -> R>,
}
impl<R: Runtime> Push<R> {
    pub async fn register(&self) -> Result<Registration, String> {
        #[cfg(target_os = "ios")]
        {
            self.handle.run_mobile_plugin_async("register", ()).await
                .map_err(|_| "Notifications couldn't be registered. Check notification permissions and try again.".into())
        }
        #[cfg(not(target_os = "ios"))]
        {
            Err("Push registration is available only on iOS.".into())
        }
    }
}
pub trait PushExt<R: Runtime> {
    fn push(&self) -> &Push<R>;
}
impl<R: Runtime, T: Manager<R>> PushExt<R> for T {
    fn push(&self) -> &Push<R> {
        self.state::<Push<R>>().inner()
    }
}
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::<R>::new("yoke-push")
        .setup(|app, api| {
            #[cfg(target_os = "ios")]
            let handle = api.register_ios_plugin(init_plugin_yoke_push)?;
            #[cfg(not(target_os = "ios"))]
            let _ = api;
            app.manage(Push::<R> {
                #[cfg(target_os = "ios")]
                handle,
                _runtime: std::marker::PhantomData,
            });
            Ok(())
        })
        .build()
}
