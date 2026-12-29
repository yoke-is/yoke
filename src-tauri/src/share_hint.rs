//! The small panel that floats over the browser after Share opens a site's post box: the site's
//! link can't carry a picture, so it says to press ⌘V, and copies the picture or the caption again,
//! and opens the post again for someone the site sent off to sign in or sign up.
//! It needs no macOS permission and never takes the browser's focus. Paste for me, on the panel, is
//! the one part that asks for a permission: with it, Yoke pastes once the post box is there
//! (share_paste.rs).

use crate::bridge::BridgeError;

#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize)]
pub(crate) enum Site {
    X,
    LinkedIn,
    Facebook,
}

/// The panel's heading, and the one line under it when there is a second step. `typed`: the site's
/// link couldn't carry the caption. LinkedIn takes no pasted picture, but the file picker its
/// picture icon opens does.
#[cfg(any(target_os = "macos", test))]
fn words(site: Site, typed: bool) -> (&'static str, &'static str) {
    match (site, typed) {
        (Site::LinkedIn, false) => ("Click the picture icon, then press ⌘V", "Then click Open."),
        (Site::LinkedIn, true) => (
            "Click the picture icon, then press ⌘V",
            "Then click Open, and use Copy caption.",
        ),
        (_, false) => ("Press ⌘V to add your picture", ""),
        (_, true) => (
            "Press ⌘V to add your picture",
            "Then use Copy caption and press ⌘V again.",
        ),
    }
}

#[cfg(target_os = "macos")]
pub(crate) use mac::show;

#[cfg(not(target_os = "macos"))]
pub(crate) async fn show(
    _app: tauri::AppHandle,
    _stop: std::sync::Arc<crate::stop::Stop>,
    _site: Site,
    _picture: Vec<u8>,
    _caption: String,
    _url: String,
    _linked: bool,
) -> Result<(), BridgeError> {
    Err(BridgeError::Failed(
        "The paste reminder is unavailable on this platform.".into(),
    ))
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use crate::share_paste;
    use objc2::{
        define_class, msg_send,
        rc::Retained,
        runtime::{AnyObject, NSObject, ProtocolObject},
        sel, AnyThread, DefinedClass, MainThreadMarker, MainThreadOnly,
    };
    use objc2_app_kit::{
        NSBackingStoreType, NSBitmapImageFileType, NSBitmapImageRep, NSButton, NSDragOperation,
        NSDraggingContext, NSDraggingItem, NSDraggingSession, NSDraggingSource, NSEvent,
        NSFloatingWindowLevel, NSFont, NSImageView, NSLayoutAttribute, NSPanel, NSPasteboard,
        NSPasteboardTypeFileURL, NSPasteboardTypePNG, NSPasteboardTypeString, NSScreen,
        NSStackView, NSTextField, NSUserInterfaceLayoutOrientation, NSView,
        NSWindowCollectionBehavior, NSWindowStyleMask, NSWorkspace,
    };
    use objc2_foundation::{
        NSArray, NSBundle, NSData, NSDictionary, NSEdgeInsets, NSObjectNSDelayedPerforming,
        NSObjectProtocol, NSPoint, NSRect, NSSize, NSString, NSURL,
    };
    use std::{
        cell::{Cell, RefCell},
        sync::Arc,
        time::Duration,
    };

    const TEXT_WIDTH: f64 = 440.0;
    /// Long enough to sign up and start a post.
    const SHOWN_SECS: f64 = 900.0;
    /// The browser comes forward first, so the panel opens on the screen it is on.
    const BROWSER_OPENS: Duration = Duration::from_secs(1);

    const ICON: f64 = 72.0;
    const LOOK_EVERY: Duration = Duration::from_millis(500);
    const SITE_READS: Duration = Duration::from_millis(700);

    thread_local! {
        /// The one panel on screen, with what its buttons copy.
        static HINT: RefCell<Option<Retained<Hint>>> = const { RefCell::new(None) };
    }

    pub(super) struct Ivars {
        panel: Retained<NSPanel>,
        title: Retained<NSTextField>,
        line: Retained<NSTextField>,
        /// The site's own steps, put back once Yoke is allowed.
        steps: (&'static str, &'static str),
        buttons: Retained<NSStackView>,
        /// Yoke's icon, to drag into System Settings, and the way back to that page.
        allow: Retained<NSStackView>,
        /// The person is allowing Yoke in System Settings.
        allowing: Cell<bool>,
        png: Retained<NSData>,
        /// The picture as a file, for a site whose file picker it is pasted in.
        file: Option<Retained<NSString>>,
        /// The clipboard's count when the picture was last put there: another count means the
        /// person has copied something since, which Yoke must not paste.
        ours: Cell<isize>,
        /// A post was opened and Yoke hasn't pasted in it yet.
        waiting: Cell<bool>,
        caption: Retained<NSString>,
        url: String,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[ivars = Ivars]
        #[name = "YokeShareHint"]
        pub(super) struct Hint;

        impl Hint {
            #[unsafe(method(copyPicture:))]
            fn copy_picture(&self, _sender: Option<&AnyObject>) {
                let copied = self.put_picture();
                self.say(copied, "Picture copied. Press ⌘V in your post.");
            }

            #[unsafe(method(openAgain:))]
            fn open_again(&self, _sender: Option<&AnyObject>) {
                self.reopen();
            }

            #[unsafe(method(copyCaption:))]
            fn copy_caption(&self, _sender: Option<&AnyObject>) {
                let copied = self.put_caption();
                self.say(copied, "Caption copied. Press ⌘V in your post.");
            }

            #[unsafe(method(pasteForMe:))]
            fn paste_for_me(&self, _sender: Option<&AnyObject>) {
                self.ivars().allowing.set(true);
                self.show_step(
                    "Drag Yoke into the list",
                    "Then choose your browser. Yoke uses this only to paste in the post you open.",
                );
                // one-shot: `open` can take a moment, and this is the main thread.
                std::thread::spawn(|| {
                    if let Err(e) = crate::links::open_app_control() {
                        crate::applog::write(&format!("Opening System Settings: {e}"));
                    }
                });
            }

            #[unsafe(method(expire:))]
            fn expire(&self, _sender: Option<&AnyObject>) {
                self.ivars().panel.close();
                // A newer panel has taken the slot when this one was replaced.
                HINT.with(|slot| {
                    if slot.borrow().as_deref().is_some_and(|now| std::ptr::eq(now, self)) {
                        slot.take();
                    }
                });
            }
        }
    );

    define_class!(
        /// Yoke's icon, which drops the app itself on System Settings' list of allowed apps.
        #[unsafe(super(NSImageView))]
        #[thread_kind = MainThreadOnly]
        #[name = "YokeAppIcon"]
        struct AppIcon;

        unsafe impl NSObjectProtocol for AppIcon {}

        unsafe impl NSDraggingSource for AppIcon {
            #[unsafe(method(draggingSession:sourceOperationMaskForDraggingContext:))]
            fn operations(&self, _: &NSDraggingSession, _: NSDraggingContext) -> NSDragOperation {
                NSDragOperation::Copy
            }
        }

        impl AppIcon {
            /// The first press starts the drag, though Settings is the app in front.
            #[unsafe(method(acceptsFirstMouse:))]
            fn accepts_first_mouse(&self, _event: Option<&NSEvent>) -> bool {
                true
            }

            #[unsafe(method(mouseDown:))]
            fn mouse_down(&self, event: &NSEvent) {
                let app = NSBundle::mainBundle().bundleURL();
                let item = NSDraggingItem::initWithPasteboardWriter(
                    NSDraggingItem::alloc(),
                    ProtocolObject::from_ref(&*app),
                );
                let image = self.image();
                // SAFETY: an NSImage is one of the contents a dragging item takes.
                unsafe {
                    item.setDraggingFrame_contents(self.bounds(), image.as_deref().map(|i| i as _))
                };
                self.beginDraggingSessionWithItems_event_source(
                    &NSArray::from_retained_slice(&[item]),
                    event,
                    ProtocolObject::from_ref(self),
                );
            }
        }
    );

    fn app_icon(main: MainThreadMarker) -> Retained<AppIcon> {
        let icon: Retained<AppIcon> = unsafe { msg_send![AppIcon::alloc(main), init] };
        let path = NSBundle::mainBundle().bundlePath();
        let image = NSWorkspace::sharedWorkspace().iconForFile(&path);
        image.setSize(NSSize::new(ICON, ICON));
        icon.setImage(Some(&image));
        icon.setToolTip(Some(&NSString::from_str("Drag Yoke into the list")));
        icon
    }

    impl Hint {
        /// Back to the post, which Yoke now pastes in by itself.
        fn allowed(&self) {
            self.ivars().allowing.set(false);
            let (title, line) = self.ivars().steps;
            self.show_step(title, line);
            self.reopen();
        }

        fn reopen(&self) {
            let copied = self.put_picture();
            let url = self.ivars().url.clone();
            self.ivars().waiting.set(true);
            // one-shot: `open` can take a moment, and this is the main thread.
            std::thread::spawn(move || {
                if let Err(e) = crate::links::open(&url) {
                    crate::applog::write(&format!("Opening the post again: {e}"));
                }
            });
            self.say(copied, "Picture copied. Press ⌘V in your post.");
        }

        fn show_step(&self, title: &str, line: &str) {
            let ivars = self.ivars();
            ivars.title.setStringValue(&NSString::from_str(title));
            ivars.line.setStringValue(&NSString::from_str(line));
            ivars.line.setHidden(line.is_empty());
            ivars.buttons.setHidden(ivars.allowing.get());
            ivars.allow.setHidden(!ivars.allowing.get());
            if let Some(content) = ivars.panel.contentView() {
                // A window grows down from its top; this one sits at the bottom of the screen.
                let origin = ivars.panel.frame().origin;
                ivars
                    .panel
                    .setContentSize(NSSize::new(TEXT_WIDTH + 36.0, content.fittingSize().height));
                ivars.panel.setFrameOrigin(origin);
            }
        }

        fn put_picture(&self) -> bool {
            let board = NSPasteboard::generalPasteboard();
            board.clearContents();
            let mut copied =
                board.setData_forType(Some(&self.ivars().png), unsafe { NSPasteboardTypePNG });
            if let Some(file) = &self.ivars().file {
                copied &= board.setString_forType(file, unsafe { NSPasteboardTypeFileURL });
            }
            self.ivars().ours.set(board.changeCount());
            copied
        }

        fn put_caption(&self) -> bool {
            let board = NSPasteboard::generalPasteboard();
            board.clearContents();
            board.setString_forType(&self.ivars().caption, unsafe { NSPasteboardTypeString })
        }

        fn say(&self, copied: bool, done: &str) {
            let text = if copied {
                done
            } else {
                "Couldn’t copy it. Try again."
            };
            self.ivars().title.setStringValue(&NSString::from_str(text));
        }
    }

    fn caption_given(caption: &str) -> bool {
        !caption.trim().is_empty()
    }

    /// The picture as PNG, which every browser pastes.
    fn png(picture: &[u8]) -> Option<Retained<NSData>> {
        let data = NSData::with_bytes(picture);
        if picture.starts_with(b"\x89PNG") {
            return Some(data);
        }
        let image = NSBitmapImageRep::imageRepWithData(&data)?;
        unsafe {
            image.representationUsingType_properties(
                NSBitmapImageFileType::PNG,
                &NSDictionary::new(),
            )
        }
    }

    pub(crate) async fn show(
        app: tauri::AppHandle,
        stop: Arc<crate::stop::Stop>,
        site: Site,
        picture: Vec<u8>,
        caption: String,
        url: String,
        linked: bool,
    ) -> Result<(), BridgeError> {
        let unavailable = || BridgeError::Failed("Couldn’t show the paste reminder.".into());
        // one-shot: a second's wait.
        let _ = tauri::async_runtime::spawn_blocking(|| std::thread::sleep(BROWSER_OPENS)).await;
        let (reply, mut result) = tauri::async_runtime::channel(1);
        let types_caption = !linked && caption_given(&caption);
        app.run_on_main_thread(move || {
            let shown = MainThreadMarker::new()
                .and_then(|main| present(site, &picture, &caption, url, linked, main));
            let _ = reply.try_send(shown);
        })
        .map_err(|_| unavailable())?;
        let id = result.recv().await.flatten().ok_or_else(unavailable)?;
        if site != Site::LinkedIn {
            crate::stop::spawn("share-paste", move || {
                watch(&app, &stop, site, id, types_caption)
            });
        }
        Ok(())
    }

    /// Runs `f` on the main thread with panel `id`, unless it has closed or been replaced.
    fn with_panel<T: Send + 'static>(
        app: &tauri::AppHandle,
        id: isize,
        f: impl FnOnce(&Hint) -> T + Send + 'static,
    ) -> Option<T> {
        let (reply, answer) = std::sync::mpsc::channel();
        app.run_on_main_thread(move || {
            let hint = HINT.with(|slot| slot.borrow().clone());
            let open = hint
                .filter(|h| h.ivars().panel.windowNumber() == id && h.ivars().panel.isVisible());
            let _ = reply.send(open.map(|h| f(&h)));
        })
        .ok()?;
        answer.recv().ok().flatten()
    }

    /// While the panel is open and Yoke is allowed to, pastes once in each post opened, however
    /// long signing in to the site takes first. Ends with the panel, or when everything is stopped.
    fn watch(
        app: &tauri::AppHandle,
        stop: &crate::stop::Stop,
        site: Site,
        id: isize,
        types_caption: bool,
    ) {
        let mut browser = share_paste::Browser::default();
        let mut settled = false;
        loop {
            std::thread::sleep(LOOK_EVERY);
            let allowed = share_paste::allowed();
            let Some(waiting) = with_panel(app, id, move |hint| {
                if allowed && hint.ivars().allowing.get() {
                    hint.allowed();
                    return false;
                }
                hint.ivars().waiting.get()
                    && NSPasteboard::generalPasteboard().changeCount() == hint.ivars().ours.get()
            }) else {
                return;
            };
            if stop.is_stopped() {
                return;
            }
            // Two looks in a row, so the page has settled and the cursor is there to stay.
            let there = waiting && allowed && browser.is_at_post(site);
            if !there || !std::mem::replace(&mut settled, there) {
                settled = there;
                continue;
            }
            settled = false;
            if types_caption {
                if with_panel(app, id, Hint::put_caption) != Some(true) || !browser.paste(site) {
                    with_panel(app, id, Hint::put_picture);
                    continue;
                }
                // The site reads the clipboard a moment after the press.
                std::thread::sleep(SITE_READS);
                with_panel(app, id, Hint::put_picture);
            }
            let pasted = !stop.is_stopped() && browser.paste(site);
            // Never tried twice: a caption or picture could land a second time.
            with_panel(app, id, move |hint| {
                hint.ivars().waiting.set(false);
                if pasted {
                    hint.say(true, "Pasted. Check it, then post it yourself.");
                }
            });
        }
    }

    pub(super) fn present(
        site: Site,
        picture: &[u8],
        caption: &str,
        url: String,
        linked: bool,
        main: MainThreadMarker,
    ) -> Option<isize> {
        let png = png(picture)?;
        let file = match site {
            Site::LinkedIn => {
                let path = crate::capture::save_drawing(&png.to_vec()).ok()?;
                let path = NSString::from_str(&path.to_string_lossy());
                Some(NSURL::fileURLWithPath(&path).absoluteString()?)
            }
            _ => None,
        };
        let typed = !linked && caption_given(caption);
        let steps = words(site, typed);
        let style = NSWindowStyleMask::Titled
            | NSWindowStyleMask::Closable
            | NSWindowStyleMask::NonactivatingPanel;
        let panel = NSPanel::initWithContentRect_styleMask_backing_defer(
            NSPanel::alloc(main),
            NSRect::ZERO,
            style,
            NSBackingStoreType::Buffered,
            false,
        );
        panel.setTitle(&NSString::from_str("Yoke"));
        // Kept by `HINT`, not by AppKit's own count.
        unsafe { panel.setReleasedWhenClosed(false) };
        panel.setFloatingPanel(true);
        panel.setLevel(NSFloatingWindowLevel);
        // Yoke is behind the browser while this is read, and ⌘V has to go to the browser.
        panel.setHidesOnDeactivate(false);
        panel.setBecomesKeyOnlyIfNeeded(true);
        panel.setCollectionBehavior(
            NSWindowCollectionBehavior::CanJoinAllSpaces
                | NSWindowCollectionBehavior::FullScreenAuxiliary,
        );

        let label = |text: &str, font: &NSFont| {
            let label = NSTextField::wrappingLabelWithString(&NSString::from_str(text), main);
            label.setFont(Some(font));
            label.setSelectable(false);
            label.setPreferredMaxLayoutWidth(TEXT_WIDTH);
            label
        };
        let title = label("", &NSFont::boldSystemFontOfSize(20.0));
        let line = label("", &NSFont::systemFontOfSize(13.0));
        let buttons = NSStackView::stackViewWithViews(&NSArray::new(), main);
        let icon = app_icon(main);
        let allow =
            NSStackView::stackViewWithViews(&NSArray::from_slice(&[&*icon as &NSView]), main);

        let hint = Hint::alloc(main).set_ivars(Ivars {
            panel: panel.clone(),
            title: title.clone(),
            line: line.clone(),
            steps,
            buttons: buttons.clone(),
            allow: allow.clone(),
            allowing: Cell::new(false),
            png,
            file,
            ours: Cell::new(0),
            waiting: Cell::new(true),
            caption: NSString::from_str(caption),
            url,
        });
        let hint: Retained<Hint> = unsafe { msg_send![super(hint), init] };
        let button = |text: &str, action| unsafe {
            NSButton::buttonWithTitle_target_action(
                &NSString::from_str(text),
                Some(&hint),
                Some(action),
                main,
            )
        };
        buttons.addArrangedSubview(&button("Copy picture", sel!(copyPicture:)));
        if typed {
            buttons.addArrangedSubview(&button("Copy caption", sel!(copyCaption:)));
        }
        let again = button("Open post again", sel!(openAgain:));
        again.setToolTip(Some(&NSString::from_str(
            "If you had to sign in or sign up first",
        )));
        buttons.addArrangedSubview(&again);
        if site != Site::LinkedIn && !share_paste::allowed() {
            buttons.addArrangedSubview(&button("Paste for me…", sel!(pasteForMe:)));
        }
        allow.addArrangedSubview(&button("Open Settings again", sel!(pasteForMe:)));

        let content = NSStackView::stackViewWithViews(
            &NSArray::from_slice(&[
                &*title as &NSView,
                &*line as &NSView,
                &*allow as &NSView,
                &*buttons as &NSView,
            ]),
            main,
        );
        content.setOrientation(NSUserInterfaceLayoutOrientation::Vertical);
        content.setAlignment(NSLayoutAttribute::Leading);
        content.setSpacing(10.0);
        content.setEdgeInsets(NSEdgeInsets {
            top: 14.0,
            left: 18.0,
            bottom: 16.0,
            right: 18.0,
        });
        panel.setContentView(Some(&content));
        hint.show_step(steps.0, steps.1);

        // Low on the screen, clear of the post boxes, which open at the top or in the middle.
        let screen = NSScreen::mainScreen(main)?.visibleFrame();
        let size = panel.frame().size;
        panel.setFrameOrigin(NSPoint::new(
            screen.origin.x + (screen.size.width - size.width) / 2.0,
            screen.origin.y + 32.0,
        ));
        if let Some(previous) = HINT.with(|slot| slot.replace(Some(hint.clone()))) {
            previous.ivars().panel.close();
        }
        hint.put_picture();
        panel.orderFrontRegardless();
        unsafe { hint.performSelector_withObject_afterDelay(sel!(expire:), None, SHOWN_SECS) };
        Some(panel.windowNumber())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_panel_says_only_the_steps_that_are_left() {
        for (site, typed, title, line) in [
            (Site::X, false, "Press ⌘V to add your picture", ""),
            (
                Site::X,
                true,
                "Press ⌘V to add your picture",
                "Then use Copy caption and press ⌘V again.",
            ),
            (Site::Facebook, false, "Press ⌘V to add your picture", ""),
            (
                Site::Facebook,
                true,
                "Press ⌘V to add your picture",
                "Then use Copy caption and press ⌘V again.",
            ),
            (
                Site::LinkedIn,
                false,
                "Click the picture icon, then press ⌘V",
                "Then click Open.",
            ),
            (
                Site::LinkedIn,
                true,
                "Click the picture icon, then press ⌘V",
                "Then click Open, and use Copy caption.",
            ),
        ] {
            assert_eq!(words(site, typed), (title, line), "{site:?}");
        }
    }
}
