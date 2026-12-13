//! Opens a sign-in page in iOS's ASWebAuthenticationSession and hands back the
//! URL it redirected to. On any other platform it says so instead.

use tauri::{
    plugin::{Builder, TauriPlugin},
    Manager, Runtime,
};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_web_auth);

/// Why a sign-in page didn't come back with a redirect.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WebAuthError {
    /// The person closed the sheet.
    Cancelled,
    Failed(String),
}

pub struct WebAuth<R: Runtime> {
    #[cfg(target_os = "ios")]
    handle: tauri::plugin::PluginHandle<R>,
    _runtime: std::marker::PhantomData<fn() -> R>,
}

impl<R: Runtime> WebAuth<R> {
    /// Shows `url` and waits for its redirect to `scheme:`. Blocks: call it off the main thread.
    pub fn authenticate(&self, url: &str, scheme: &str) -> Result<String, WebAuthError> {
        #[cfg(target_os = "ios")]
        {
            #[derive(serde::Serialize)]
            #[serde(rename_all = "camelCase")]
            struct Args<'a> {
                url: &'a str,
                callback_scheme: &'a str,
            }
            #[derive(serde::Deserialize)]
            struct Redirect {
                url: String,
            }
            let args = Args {
                url,
                callback_scheme: scheme,
            };
            match self
                .handle
                .run_mobile_plugin::<Redirect>("authenticate", args)
            {
                Ok(r) => Ok(r.url),
                Err(tauri::plugin::mobile::PluginInvokeError::InvokeRejected(r))
                    if r.code.as_deref() == Some("cancelled") =>
                {
                    Err(WebAuthError::Cancelled)
                }
                Err(e) => Err(WebAuthError::Failed(e.to_string())),
            }
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = (url, scheme);
            Err(WebAuthError::Failed(
                "this sign-in sheet exists only on iOS".into(),
            ))
        }
    }
}

pub trait WebAuthExt<R: Runtime> {
    fn web_auth(&self) -> &WebAuth<R>;
}

impl<R: Runtime, T: Manager<R>> WebAuthExt<R> for T {
    fn web_auth(&self) -> &WebAuth<R> {
        self.state::<WebAuth<R>>().inner()
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::<R>::new("web-auth")
        .setup(|app, api| {
            #[cfg(target_os = "ios")]
            let handle = api.register_ios_plugin(init_plugin_web_auth)?;
            #[cfg(not(target_os = "ios"))]
            let _ = api;
            app.manage(WebAuth::<R> {
                #[cfg(target_os = "ios")]
                handle,
                _runtime: std::marker::PhantomData,
            });
            Ok(())
        })
        .build()
}
