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

/// The panel's heading, and the one line under it when there is a second step. `typed`: there is a
/// caption the site's link couldn't carry. LinkedIn takes no pasted picture, but the file picker its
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

/// Where the panel stands. What it says changes with it, in `show_step`.
#[cfg(any(target_os = "macos", test))]
#[derive(Clone, Copy, Debug, PartialEq)]
enum Stage {
    /// A post was opened that Yoke will paste in.
    Waiting,
    /// Yoke's one try in that post.
    Pasting,
    /// It asks the person to press ⌘V.
    ByHand,
    /// The person is allowing Yoke in System Settings.
    Allowing,
    /// The post is to be opened again.
    Reopening,
    Done,
}

/// What the watcher does next.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug, PartialEq)]
enum Turn {
    Idle,
    Look,
    Reopen,
    /// Yoke may not paste (any more): the person does.
    HandOver,
    /// The person copied something else, so ⌘V would no longer paste the picture.
    Replaced,
}

#[cfg(any(target_os = "macos", test))]
fn turn(stage: Stage, allowed: bool, stopped: bool, clipboard_ours: bool) -> Turn {
    match stage {
        Stage::Done | Stage::Pasting => Turn::Idle,
        Stage::Reopening => Turn::Reopen,
        Stage::Allowing if !allowed => Turn::Idle,
        _ if !clipboard_ours => Turn::Replaced,
        Stage::ByHand => Turn::Idle,
        _ if stopped || !allowed => Turn::HandOver,
        Stage::Allowing => Turn::Reopen,
        Stage::Waiting => Turn::Look,
    }
}

#[cfg(any(target_os = "macos", test))]
#[derive(Clone, Copy, Debug, PartialEq)]
enum Act {
    Caption,
    Picture,
    Press,
    /// The site reads the clipboard a moment after the press.
    Rest,
}

/// The caption, if it has to be pasted, then the picture. Ends at the first act that fails, and
/// none is tried again: a press that reports a failure may still have pasted.
#[cfg(any(target_os = "macos", test))]
fn paste_in(typed: bool, mut act: impl FnMut(Act) -> bool) -> bool {
    let caption = !typed
        || [Act::Caption, Act::Press, Act::Rest]
            .into_iter()
            .all(&mut act);
    caption && act(Act::Picture) && act(Act::Press)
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
        paste_for_me: Retained<NSButton>,
        /// Yoke's icon, to drag into System Settings, and the way back to that page.
        allow: Retained<NSStackView>,
        png: Retained<NSData>,
        /// The picture as a file, for a site whose file picker it is pasted in.
        file: Option<Retained<NSString>>,
        /// The clipboard's count when Yoke last put something there: another count means the person
        /// has copied something since, which Yoke must neither paste nor replace.
        ours: Cell<isize>,
        stage: Cell<Stage>,
        site: Site,
        typed: bool,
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
                let next = match self.ivars().site {
                    Site::LinkedIn => "Click the picture icon, press ⌘V, then click Open.",
                    _ => "Press ⌘V in your post.",
                };
                let copied = self.put_picture();
                self.copied(copied, "Picture copied", next);
            }

            #[unsafe(method(openAgain:))]
            fn open_again(&self, _sender: Option<&AnyObject>) {
                self.ivars().stage.set(Stage::Reopening);
            }

            #[unsafe(method(copyCaption:))]
            fn copy_caption(&self, _sender: Option<&AnyObject>) {
                let copied = self.put_caption();
                self.copied(copied, "Caption copied", "Press ⌘V in your post.");
            }

            #[unsafe(method(pasteForMe:))]
            fn paste_for_me(&self, _sender: Option<&AnyObject>) {
                if share_paste::allowed() {
                    return self.ivars().stage.set(Stage::Reopening);
                }
                self.show_step(
                    Stage::Allowing,
                    "Drag Yoke into the list",
                    "If macOS asks, choose your browser. Yoke’s Terminal and some agents get this access too.",
                );
                // one-shot: `open` can take a moment, and this is the main thread.
                std::thread::spawn(|| {
                    if let Err(e) = crate::links::open_app_control() {
                        crate::applog::write(&format!("Opening System Settings: {e}"));
                    }
                });
            }

            #[unsafe(method(back:))]
            fn back(&self, _sender: Option<&AnyObject>) {
                self.hand_over();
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
        /// A post was just opened: Yoke pastes in it when it may, else the person does.
        fn begin(&self) {
            let ivars = self.ivars();
            if ivars.site == Site::LinkedIn || !share_paste::allowed() {
                return self.hand_over();
            }
            self.show_step(
                Stage::Waiting,
                "Click in your post",
                if ivars.typed {
                    "Yoke adds your caption and picture. If it doesn’t, copy them here."
                } else {
                    "Yoke adds your picture. If it doesn’t, press ⌘V."
                },
            );
        }

        /// The person does the rest, by the site's own steps.
        fn hand_over(&self) {
            // Its steps start with the picture, and the caption may have been copied last.
            if self.clipboard_ours() {
                self.put_picture();
            }
            let (title, line) = self.ivars().steps;
            self.show_step(Stage::ByHand, title, line);
        }

        fn replaced(&self) {
            self.show_step(
                Stage::Done,
                "You copied something else",
                if self.ivars().typed {
                    "Press Copy picture or Copy caption to go on."
                } else {
                    "Press Copy picture to go on."
                },
            );
        }

        /// Copying by hand means pasting by hand.
        fn copied(&self, copied: bool, title: &str, next: &str) {
            if copied {
                self.show_step(Stage::ByHand, title, next);
            } else {
                self.show_step(Stage::Done, "Couldn’t copy it", "Try again.");
            }
        }

        fn show_step(&self, stage: Stage, title: &str, line: &str) {
            let ivars = self.ivars();
            ivars.stage.set(stage);
            ivars.title.setStringValue(&NSString::from_str(title));
            ivars.line.setStringValue(&NSString::from_str(line));
            ivars.line.setHidden(line.is_empty());
            ivars.buttons.setHidden(stage == Stage::Allowing);
            ivars.allow.setHidden(stage != Stage::Allowing);
            ivars
                .paste_for_me
                .setHidden(ivars.site == Site::LinkedIn || share_paste::allowed());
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
            let copied =
                board.setString_forType(&self.ivars().caption, unsafe { NSPasteboardTypeString });
            self.ivars().ours.set(board.changeCount());
            copied
        }

        /// Yoke is still at its one try, and the clipboard holds what it put there.
        fn pasting(&self) -> bool {
            self.ivars().stage.get() == Stage::Pasting && self.clipboard_ours()
        }

        fn clipboard_ours(&self) -> bool {
            NSPasteboard::generalPasteboard().changeCount() == self.ivars().ours.get()
        }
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
    ) -> Result<(), BridgeError> {
        let unavailable = || BridgeError::Failed("Couldn’t show the paste reminder.".into());
        let ready = app.clone();
        // The page has just put the picture on the clipboard. Whatever is copied after that is the
        // person's, and stays.
        let copied = on_main(&ready, |_| {
            let board = NSPasteboard::generalPasteboard();
            board
                .dataForType(unsafe { NSPasteboardTypePNG })
                .map(|_| board.changeCount())
        })
        .await
        .flatten();
        // one-shot: a second's wait.
        let _ = tauri::async_runtime::spawn_blocking(|| std::thread::sleep(BROWSER_OPENS)).await;
        let typed = !caption.trim().is_empty();
        let opened = url.clone();
        let id = on_main(&app, move |main| {
            present(site, &picture, &caption, url, typed, copied, main)
        })
        .await
        .flatten()
        .ok_or_else(unavailable)?;
        crate::stop::spawn("share-paste", move || {
            watch(&app, &stop, site, id, typed, opened)
        });
        Ok(())
    }

    async fn on_main<T: Send + 'static>(
        app: &tauri::AppHandle,
        f: impl FnOnce(MainThreadMarker) -> T + Send + 'static,
    ) -> Option<T> {
        let (reply, mut answer) = tauri::async_runtime::channel(1);
        app.run_on_main_thread(move || {
            let _ = reply.try_send(MainThreadMarker::new().map(f));
        })
        .ok()?;
        answer.recv().await.flatten()
    }

    /// The same address with a mark of its own, so that no post opened before is taken for this one.
    fn marked_anew(url: &str) -> String {
        let mut mark = [0; 4];
        getrandom::getrandom(&mut mark).expect("the system random source failed");
        let base = url.split_once('#').map_or(url, |(base, _)| base);
        format!("{base}#yoke-{:08x}", u32::from_be_bytes(mark))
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

    /// While the panel is open, keeps what it says true, opens the post again when asked, and pastes
    /// once in each post opened, however long signing in to the site takes first. Stop hands a post
    /// still waiting to the person; one opened after Resume is pasted in again.
    fn watch(
        app: &tauri::AppHandle,
        stop: &crate::stop::Stop,
        site: Site,
        id: isize,
        typed: bool,
        mut opened: String,
    ) {
        let mut browser = share_paste::Browser::default();
        loop {
            std::thread::sleep(LOOK_EVERY);
            let allowed = share_paste::allowed();
            let stopped = stop.is_stopped();
            let Some(now) = with_panel(app, id, move |hint| {
                let now = turn(
                    hint.ivars().stage.get(),
                    allowed,
                    stopped,
                    hint.clipboard_ours(),
                );
                match now {
                    Turn::HandOver => hint.hand_over(),
                    Turn::Replaced => hint.replaced(),
                    Turn::Idle | Turn::Look | Turn::Reopen => {}
                }
                now
            }) else {
                return;
            };
            if now == Turn::Reopen {
                let Some(url) = with_panel(app, id, |hint| {
                    hint.put_picture();
                    hint.begin();
                    hint.ivars().url.clone()
                }) else {
                    return;
                };
                opened = if site == Site::LinkedIn {
                    url
                } else {
                    marked_anew(&url)
                };
                if let Err(e) = crate::links::open(&opened) {
                    crate::applog::write(&format!("Opening the post again: {e}"));
                }
                std::thread::sleep(BROWSER_OPENS);
            }
            if now != Turn::Look {
                browser.rest();
                continue;
            }
            if !browser.is_at_post(site, &opened) {
                continue;
            }
            // From here this post is never tried again.
            let started = with_panel(app, id, |hint| {
                let waiting = hint.ivars().stage.get() == Stage::Waiting;
                if waiting {
                    hint.ivars().stage.set(Stage::Pasting);
                }
                waiting
            });
            if started != Some(true) {
                continue;
            }
            let pasted = paste_in(typed, |act| match act {
                Act::Caption => {
                    with_panel(app, id, |h| h.pasting() && h.put_caption()) == Some(true)
                }
                Act::Picture => {
                    with_panel(app, id, |h| h.pasting() && h.put_picture()) == Some(true)
                }
                Act::Press => browser.paste(site, &opened, || {
                    !stop.is_stopped() && with_panel(app, id, Hint::pasting) == Some(true)
                }),
                Act::Rest => {
                    std::thread::sleep(SITE_READS);
                    true
                }
            });
            crate::applog::write(&format!(
                "Share: {} in the new post",
                if pasted {
                    "pasted"
                } else {
                    "couldn't confirm the paste"
                }
            ));
            with_panel(app, id, move |hint| {
                // The person pressed one of the panel's buttons meanwhile, which has its own words.
                if hint.ivars().stage.get() != Stage::Pasting {
                    return;
                }
                if pasted {
                    return hint.show_step(
                        Stage::Done,
                        "Pasted",
                        "Check it, then post it yourself.",
                    );
                }
                if hint.clipboard_ours() {
                    hint.put_picture();
                }
                hint.show_step(
                    Stage::Done,
                    "Check your post",
                    "If something is missing, copy it here and press ⌘V.",
                );
            });
        }
    }

    pub(super) fn present(
        site: Site,
        picture: &[u8],
        caption: &str,
        url: String,
        typed: bool,
        copied: Option<isize>,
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
        panel.setCanHide(false);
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

        let paste_for_me = unsafe {
            NSButton::buttonWithTitle_target_action(
                &NSString::from_str("Paste for me…"),
                None,
                Some(sel!(pasteForMe:)),
                main,
            )
        };

        let hint = Hint::alloc(main).set_ivars(Ivars {
            panel: panel.clone(),
            title: title.clone(),
            line: line.clone(),
            steps,
            buttons: buttons.clone(),
            paste_for_me: paste_for_me.clone(),
            allow: allow.clone(),
            png,
            file,
            ours: Cell::new(0),
            stage: Cell::new(Stage::Done),
            site,
            typed,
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
        let again = button("Open again", sel!(openAgain:));
        again.setToolTip(Some(&NSString::from_str(
            "If you had to sign in or sign up first",
        )));
        buttons.addArrangedSubview(&again);
        unsafe { paste_for_me.setTarget(Some(&hint)) };
        buttons.addArrangedSubview(&paste_for_me);
        allow.addArrangedSubview(&button("Open Settings again", sel!(pasteForMe:)));
        allow.addArrangedSubview(&button("Back", sel!(back:)));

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
        if copied == Some(NSPasteboard::generalPasteboard().changeCount()) {
            hint.put_picture();
            hint.begin();
        } else {
            hint.replaced();
        }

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

    #[test]
    fn each_stage_does_only_what_is_still_right() {
        use Stage::*;
        for (stage, allowed, stopped, ours, next) in [
            (Waiting, true, false, true, Turn::Look),
            (Waiting, true, true, true, Turn::HandOver),
            (Waiting, false, false, true, Turn::HandOver),
            (Waiting, true, false, false, Turn::Replaced),
            (ByHand, false, false, true, Turn::Idle),
            (ByHand, false, false, false, Turn::Replaced),
            (Allowing, false, false, true, Turn::Idle),
            (Allowing, false, false, false, Turn::Idle),
            (Allowing, true, false, true, Turn::Reopen),
            (Allowing, true, true, true, Turn::HandOver),
            (Allowing, true, false, false, Turn::Replaced),
            (Reopening, true, false, false, Turn::Reopen),
            (Pasting, true, false, false, Turn::Idle),
            (Done, true, false, true, Turn::Idle),
            (Done, true, false, false, Turn::Idle),
        ] {
            assert_eq!(
                turn(stage, allowed, stopped, ours),
                next,
                "{stage:?} allowed {allowed} stopped {stopped} ours {ours}"
            );
        }
    }

    #[test]
    fn a_paste_ends_at_the_first_failure_and_tries_nothing_twice() {
        use Act::*;
        let run = |typed, fails_at: Option<usize>| {
            let mut done = Vec::new();
            let pasted = paste_in(typed, |act| {
                done.push(act);
                Some(done.len()) != fails_at
            });
            (pasted, done)
        };
        assert_eq!(run(false, None), (true, vec![Picture, Press]));
        assert_eq!(
            run(true, None),
            (true, vec![Caption, Press, Rest, Picture, Press])
        );
        assert_eq!(run(true, Some(2)), (false, vec![Caption, Press]));
        assert_eq!(
            run(true, Some(4)),
            (false, vec![Caption, Press, Rest, Picture])
        );
        assert_eq!(run(false, Some(1)), (false, vec![Picture]));
    }
}
