//! Pastes into a post box Share just opened, for someone who let Yoke control their browser under
//! System Settings. It looks only at the browser in front, and presses the browser's own Edit >
//! Paste only while the cursor is in that site's post box, so nothing lands in a message or a
//! search field. It never posts.

use crate::share_hint::Site;

/// Whether a focused element of `role` on the page at `host`, `path` and `query` is `site`'s new
/// post. X writes a reply at the same path: only the address Share opens says `intent=post`, and a
/// reply opened from a link says `in_reply_to` too. LinkedIn's takes no pasted picture.
pub(crate) fn is_post_box(site: Site, host: &str, path: &str, query: &str, role: &str) -> bool {
    role == "AXTextArea"
        && match site {
            Site::X => {
                host == "x.com"
                    && path == "/compose/post"
                    && query.split('&').any(|q| q == "intent=post")
                    && !query.contains("in_reply_to")
            }
            Site::Facebook => host == "www.facebook.com" && path == "/post/create",
            Site::LinkedIn => false,
        }
}

#[cfg(target_os = "macos")]
pub(crate) use mac::*;

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use objc2::{rc::Retained, runtime::AnyObject};
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSArray, NSNumber, NSString, NSURL};
    use std::ptr::NonNull;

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

    /// The address of the page `element` is in: the outermost one, not a frame's.
    fn page(element: Object) -> Option<Retained<NSURL>> {
        let mut url = None;
        let mut at = Some(element);
        for _ in 0..200 {
            let Some(e) = at else { break };
            if text(&e, "AXRole") == "AXWebArea" {
                url = attr(&e, "AXURL")
                    .and_then(|v| v.downcast::<NSURL>().ok())
                    .or(url);
            }
            at = attr(&e, "AXParent");
        }
        url
    }

    /// The person's browser, while Yoke watches it for the post box.
    #[derive(Default)]
    pub(crate) struct Browser {
        /// The browser Yoke asked to describe its pages, to be told to stop when this is dropped.
        described: Option<Object>,
    }

    impl Browser {
        /// The default browser, when it is in front with the cursor in `site`'s post box.
        fn at_post(&mut self, site: Site) -> Option<Object> {
            let workspace = NSWorkspace::sharedWorkspace();
            let https = NSURL::URLWithString(&NSString::from_str("https://x.com"))?;
            let browser = workspace.URLForApplicationToOpenURL(&https)?.path()?;
            let front = workspace.frontmostApplication()?;
            if front.bundleURL()?.path()? != browser {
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
            let url = page(focused)?;
            is_post_box(
                site,
                &url.host()?.to_string(),
                &url.path()?.to_string(),
                &url.query().map(|q| q.to_string()).unwrap_or_default(),
                &role,
            )
            .then_some(app)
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
            paste.is_some_and(|item| {
                still() && unsafe { AXUIElementPerformAction(&*item, &*press) == 0 }
            })
        }
    }

    impl Drop for Browser {
        fn drop(&mut self) {
            if let Some(app) = &self.described {
                describe(app, false);
            }
        }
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
        for (site, host, path, query, role, yes) in [
            (Site::X, x, POST, "intent=post&text=Look", BOX, true),
            (Site::X, x, POST, "", BOX, false),
            (Site::X, x, POST, "in_reply_to=20&intent=post", BOX, false),
            (Site::X, x, POST, "text=intent=post", BOX, false),
            (Site::X, x, "/messages/1", "intent=post", BOX, false),
            (Site::X, x, POST, "intent=post", "AXTextField", false),
            (Site::X, "x.com.example", POST, "intent=post", BOX, false),
            (Site::X, facebook, "/post/create", "", BOX, false),
            (Site::Facebook, facebook, "/post/create", "", BOX, true),
            (Site::Facebook, facebook, "/messages/t/1", "", BOX, false),
            (Site::Facebook, facebook, "/", "", BOX, false),
            (
                Site::LinkedIn,
                "www.linkedin.com",
                "/sharing/compose",
                "",
                BOX,
                false,
            ),
        ] {
            assert_eq!(
                is_post_box(site, host, path, query, role),
                yes,
                "{site:?} {host}{path}?{query} {role}"
            );
        }
    }
}
