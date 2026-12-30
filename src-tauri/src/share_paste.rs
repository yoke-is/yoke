//! Pastes into a post box Share just opened, for someone who let Yoke control their browser under
//! System Settings. It looks only at the browser in front, and presses the browser's own Edit >
//! Paste only while the cursor is in that site's post box, so nothing lands in a message or a
//! search field. It never posts.

use crate::share_hint::Site;

/// Whether a focused element of `role` on the page at `host`, `path` and `query` is `site`'s new
/// post. X writes a reply at the same path: only the address Share opens says `intent=post`, and a
/// reply opened from a link says `in_reply_to` too. `within` holds the kinds of the parts of the
/// page around it: a chat open beside the post is outside X's dialog and Facebook's main part.
/// LinkedIn's takes no pasted picture.
pub(crate) fn is_post_box(
    site: Site,
    host: &str,
    path: &str,
    query: &str,
    role: &str,
    within: &[String],
) -> bool {
    let inside = |part: &str| within.iter().any(|w| w == part);
    role == "AXTextArea"
        && match site {
            Site::X => {
                host == "x.com"
                    && path == "/compose/post"
                    && query.split('&').any(|q| q == "intent=post")
                    && !query.contains("in_reply_to")
                    && inside("AXApplicationDialog")
            }
            Site::Facebook => {
                host == "www.facebook.com" && path == "/post/create" && inside("AXLandmarkMain")
            }
            Site::LinkedIn => false,
        }
}

#[cfg(target_os = "macos")]
pub(crate) use mac::*;

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use objc2::{msg_send, rc::Retained, runtime::AnyObject};
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSArray, NSBundle, NSNumber, NSString, NSURL};
    use std::{
        ptr::NonNull,
        sync::{Mutex, MutexGuard},
    };

    type Object = Retained<AnyObject>;

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> u8;
        fn AXUIElementCreateApplication(pid: i32) -> *mut AnyObject;
        fn AXUIElementSetMessagingTimeout(element: *const AnyObject, seconds: f32) -> i32;
        fn AXUIElementCopyAttributeValue(
            element: *const AnyObject,
            name: *const NSString,
            value: *mut *mut AnyObject,
        ) -> i32;
        fn AXUIElementSetAttributeValue(
            element: *const AnyObject,
            name: *const NSString,
            value: *const AnyObject,
        ) -> i32;
        fn AXUIElementPerformAction(element: *const AnyObject, action: *const NSString) -> i32;
    }

    const ENHANCED: &str = "AXEnhancedUserInterface";

    /// Whether macOS lets Yoke control another app. Only asks; it never shows the system prompt.
    pub(crate) fn allowed() -> bool {
        // SAFETY: takes nothing and returns a Boolean.
        unsafe { AXIsProcessTrusted() != 0 }
    }

    fn attr(element: &AnyObject, name: &str) -> Option<Object> {
        let mut value = std::ptr::null_mut();
        let name = NSString::from_str(name);
        // SAFETY: `element` is an AXUIElement, NSString is a CFString, and a value copied out is
        // ours to release, which `Retained` does.
        unsafe {
            (AXUIElementCopyAttributeValue(element, &*name, &mut value) == 0)
                .then(|| NonNull::new(value).and_then(|v| Retained::from_raw(v.as_ptr())))
                .flatten()
        }
    }

    fn text(element: &AnyObject, name: &str) -> String {
        attr(element, name)
            .and_then(|v| v.downcast::<NSString>().ok())
            .map(|v| v.to_string())
            .unwrap_or_default()
    }

    fn children(element: &AnyObject) -> Vec<Object> {
        attr(element, "AXChildren")
            .and_then(|v| v.downcast::<NSArray>().ok())
            .map(|v| v.to_vec())
            .unwrap_or_default()
    }

    /// The address of the page `element` is in (the outermost one, not a frame's), and the kinds of
    /// the parts of it around `element`.
    fn page(element: Object) -> Option<(Retained<NSURL>, Vec<String>)> {
        let mut url = None;
        let mut within = Vec::new();
        let mut at = Some(element);
        for _ in 0..200 {
            let Some(e) = at else { break };
            if text(&e, "AXRole") == "AXWebArea" {
                url = attr(&e, "AXURL")
                    .and_then(|v| v.downcast::<NSURL>().ok())
                    .or(url);
            }
            within.push(text(&e, "AXSubrole"));
            at = attr(&e, "AXParent");
        }
        url.map(|url| (url, within))
    }

    struct Old(Object);
    // SAFETY: an AXUIElement never changes once made, and CoreFoundation counts references atomically.
    unsafe impl Send for Old {}

    /// The boxes of posts opened before, by any panel since Yoke started, never to be pasted in again.
    fn old() -> MutexGuard<'static, Vec<Old>> {
        static OLD: Mutex<Vec<Old>> = Mutex::new(Vec::new());
        OLD.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The person's browser, while Yoke watches it for the post box.
    #[derive(Default)]
    pub(crate) struct Browser {
        /// The browser Yoke asked to describe its pages, to be told to stop when this is dropped.
        described: Option<Object>,
        /// The post box last seen.
        seen: Option<Object>,
    }

    impl Browser {
        /// The default browser, when it is in front with the cursor in `site`'s post box.
        fn at_post(&mut self, site: Site) -> Option<Object> {
            let workspace = NSWorkspace::sharedWorkspace();
            let https = NSURL::URLWithString(&NSString::from_str("https://x.com"))?;
            let browser = workspace.URLForApplicationToOpenURL(&https)?;
            let browser = NSBundle::bundleWithURL(&browser)?.bundleIdentifier()?;
            let front = workspace.frontmostApplication()?;
            if front.bundleIdentifier()? != browser {
                return None;
            }
            // SAFETY: makes an element we own for a running app.
            let app = unsafe {
                Retained::from_raw(AXUIElementCreateApplication(front.processIdentifier()))
            }?;
            // SAFETY: `app` is an AXUIElement.
            unsafe { AXUIElementSetMessagingTimeout(&*app, 1.0) };
            // Chrome describes its pages only when asked to.
            let on = attr(&app, ENHANCED)
                .and_then(|v| v.downcast::<NSNumber>().ok())
                .is_some_and(|v| v.as_bool());
            if !on && describe(&app, true) {
                self.described = Some(app.clone());
            }
            let focused = attr(&app, "AXFocusedUIElement")?;
            let role = text(&focused, "AXRole");
            let (url, within) = page(focused.clone())?;
            let new = is_post_box(
                site,
                &url.host()?.to_string(),
                &url.path()?.to_string(),
                &url.query().map(|q| q.to_string()).unwrap_or_default(),
                &role,
                &within,
            ) && !old().iter().any(|old| same(&old.0, &focused));
            if new {
                self.seen = Some(focused);
            }
            new.then_some(app)
        }

        /// The post is about to be opened again: the box in the one before is no longer the one.
        pub(crate) fn pass_over(&mut self, site: Site) {
            self.at_post(site);
            self.tried();
        }

        /// Yoke had its one try in the post last seen.
        pub(crate) fn tried(&mut self) {
            old().extend(self.seen.take().map(Old));
        }

        /// Has the browser stop describing its pages, until the next look.
        pub(crate) fn rest(&mut self) {
            if let Some(app) = self.described.take() {
                describe(&app, false);
            }
        }

        pub(crate) fn is_at_post(&mut self, site: Site) -> bool {
            self.at_post(site).is_some()
        }

        /// Press Edit > Paste, whatever language the menu is in, if `still` says so just before.
        /// False when the cursor has left the post, or the browser didn't confirm the press.
        pub(crate) fn paste(&mut self, site: Site, still: impl FnOnce() -> bool) -> bool {
            let Some(bar) = self.at_post(site).and_then(|app| attr(&app, "AXMenuBar")) else {
                return false;
            };
            let paste = children(&bar)
                .iter()
                .flat_map(|top| children(top))
                .flat_map(|menu| children(&menu))
                .find(|item| {
                    text(item, "AXMenuItemCmdChar") == "V"
                        && attr(item, "AXMenuItemCmdModifiers")
                            .and_then(|v| v.downcast::<NSNumber>().ok())
                            .is_some_and(|v| v.as_i64() == 0)
                });
            let press = NSString::from_str("AXPress");
            // SAFETY: `item` is an AXUIElement and NSString is a CFString.
            // Finding the menu item takes a while, so the cursor is checked again after it.
            paste.is_some_and(|item| {
                self.is_at_post(site)
                    && still()
                    && unsafe { AXUIElementPerformAction(&*item, &*press) == 0 }
            })
        }
    }

    impl Drop for Browser {
        fn drop(&mut self) {
            self.rest();
        }
    }

    fn same(a: &AnyObject, b: &AnyObject) -> bool {
        // SAFETY: AXUIElements answer `isEqual:` as every CoreFoundation object does.
        unsafe { msg_send![a, isEqual: b] }
    }

    fn describe(app: &AnyObject, on: bool) -> bool {
        let name = NSString::from_str(ENHANCED);
        // SAFETY: `app` is an AXUIElement; NSString and a boolean NSNumber are CF types.
        unsafe {
            AXUIElementSetAttributeValue(
                app,
                &*name,
                Retained::as_ptr(&NSNumber::new_bool(on)).cast(),
            ) == 0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_sites_own_new_post_takes_a_paste() {
        const BOX: &str = "AXTextArea";
        const POST: &str = "/compose/post";
        let (x, facebook) = ("x.com", "www.facebook.com");
        const DIALOG: &str = "AXApplicationDialog";
        const MAIN: &str = "AXLandmarkMain";
        for (site, host, path, query, role, within, yes) in [
            (Site::X, x, POST, "intent=post&text=Look", BOX, DIALOG, true),
            (Site::X, x, POST, "intent=post", BOX, "", false),
            (Site::X, x, POST, "", BOX, DIALOG, false),
            (
                Site::X,
                x,
                POST,
                "in_reply_to=20&intent=post",
                BOX,
                DIALOG,
                false,
            ),
            (Site::X, x, POST, "text=intent=post", BOX, DIALOG, false),
            (Site::X, x, "/messages/1", "intent=post", BOX, DIALOG, false),
            (
                Site::X,
                x,
                POST,
                "intent=post",
                "AXTextField",
                DIALOG,
                false,
            ),
            (
                Site::X,
                "x.com.example",
                POST,
                "intent=post",
                BOX,
                DIALOG,
                false,
            ),
            (Site::X, facebook, "/post/create", "", BOX, MAIN, false),
            (
                Site::Facebook,
                facebook,
                "/post/create",
                "",
                BOX,
                MAIN,
                true,
            ),
            (Site::Facebook, facebook, "/post/create", "", BOX, "", false),
            (
                Site::Facebook,
                facebook,
                "/messages/t/1",
                "",
                BOX,
                MAIN,
                false,
            ),
            (Site::Facebook, facebook, "/", "", BOX, MAIN, false),
            (
                Site::LinkedIn,
                "www.linkedin.com",
                "/sharing/compose",
                "",
                BOX,
                DIALOG,
                false,
            ),
        ] {
            assert_eq!(
                is_post_box(site, host, path, query, role, &["".into(), within.into()]),
                yes,
                "{site:?} {host}{path}?{query} {role} in {within:?}"
            );
        }
    }
}
