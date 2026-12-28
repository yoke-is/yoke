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
    /// Whether this iOS can end a sign-in on an https address (17.4 or newer). Blocks: call it off
    /// the main thread.
    pub fn takes_https(&self) -> Result<bool, WebAuthError> {
        #[cfg(target_os = "ios")]
        {
            #[derive(serde::Deserialize)]
            struct Answer {
                supported: bool,
            }
            self.handle
                .run_mobile_plugin::<Answer>("takesHttps", ())
                .map(|a| a.supported)
                .map_err(|e| WebAuthError::Failed(e.to_string()))
        }
        #[cfg(not(target_os = "ios"))]
        Ok(false)
    }

    /// Opens `url`, an https address, in the person's browser. Blocks: call it off the main thread.
    pub fn open(&self, url: &str) -> Result<(), WebAuthError> {
        #[cfg(target_os = "ios")]
        {
            #[derive(serde::Serialize)]
            struct Args<'a> {
                url: &'a str,
            }
            #[derive(serde::Deserialize)]
            struct Opened {}
            self.handle
                .run_mobile_plugin::<Opened>("openInBrowser", Args { url })
                .map(|_| ())
                .map_err(|e| WebAuthError::Failed(e.to_string()))
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = url;
            Err(WebAuthError::Failed("this opens only on iOS".into()))
        }
    }

    /// Shows `url` and waits for its redirect to `callback`: an address at the app's own scheme,
    /// or an https one the app is entitled to claim, where `takes_https`. Blocks: call it off the
    /// main thread.
    pub fn authenticate(&self, url: &str, callback: &str) -> Result<String, WebAuthError> {
        #[cfg(target_os = "ios")]
        {
            #[derive(serde::Serialize)]
            struct Args<'a> {
                url: &'a str,
                callback: &'a str,
            }
            #[derive(serde::Deserialize)]
            struct Redirect {
                url: String,
            }
            let args = Args { url, callback };
            match self
                .handle
                .run_mobile_plugin::<Redirect>("authenticate", args)
            {
                Ok(r) => Ok(r.url),
                Err(tauri::plugin::mobile::PluginInvokeError::InvokeRejected(r)) => {
                    Err(rejected(r.code.as_deref(), r.message))
                }
                Err(e) => Err(WebAuthError::Failed(e.to_string())),
            }
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = (url, callback);
            Err(WebAuthError::Failed(
                "this sign-in sheet exists only on iOS".into(),
            ))
        }
    }
}

/// The Swift side's rejection, by its code: a closed sheet, or a tap while one is already
/// open (that sheet still answers), is no failure.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
fn rejected(code: Option<&str>, message: Option<String>) -> WebAuthError {
    match code {
        Some("cancelled" | "busy") => WebAuthError::Cancelled,
        _ => WebAuthError::Failed(
            message
                .filter(|m| !m.is_empty())
                .unwrap_or_else(|| "the sign-in sheet failed".into()),
        ),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_closed_or_already_open_sheet_counts_as_cancelled() {
        assert_eq!(rejected(Some("cancelled"), None), WebAuthError::Cancelled);
        assert_eq!(rejected(Some("busy"), None), WebAuthError::Cancelled);
        assert_eq!(
            rejected(Some("other"), Some("couldn't open it".into())),
            WebAuthError::Failed("couldn't open it".into())
        );
        assert_eq!(
            rejected(None, Some("cancelled".into())),
            WebAuthError::Failed("cancelled".into())
        );
        assert_eq!(
            rejected(Some("other"), Some(String::new())),
            WebAuthError::Failed("the sign-in sheet failed".into())
        );
    }
}
