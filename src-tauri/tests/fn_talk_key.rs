//! Drives the Fn (Globe, key code 63) talk-key monitor with real AppKit modifier-change events: it
//! checks what reaches the page and which events the monitor's block keeps from AppKit, then that
//! AppKit calls the installed monitor for events dispatched through NSApplication's own queue.
//! NSApplication must run on the main thread, which libtest's runner never gives a test, so this
//! test has its own main(). It opens no window and takes no Dock icon (activation policy
//! Prohibited), and the events go only to this process's own queue.
//!
//! What macOS does with an event a monitor returns nil for (no emoji picker, no dictation) is
//! AppKit's contract, not checked here: local monitors run in no defined order, so another
//! monitor can't stand in for the rest of AppKit.

#[cfg(target_os = "macos")]
fn main() {
    mac::run();
}

#[cfg(not(target_os = "macos"))]
fn main() {}

#[cfg(target_os = "macos")]
mod mac {
    use objc2::rc::Retained;
    use objc2::MainThreadMarker;
    use objc2_app_kit::{
        NSApplication, NSApplicationActivationPolicy, NSEvent, NSEventMask, NSEventModifierFlags,
        NSEventType,
    };
    use objc2_foundation::{ns_string, NSDate, NSDefaultRunLoopMode, NSPoint};
    use std::cell::RefCell;
    use std::ptr::NonNull;
    use std::rc::Rc;
    use yoke_lib::voice::talk_key;

    const FN: u16 = 63;
    const SHIFT: u16 = 56;

    type Page = Rc<RefCell<Vec<bool>>>;

    fn flags_changed(code: u16, flags: NSEventModifierFlags) -> Retained<NSEvent> {
        NSEvent::keyEventWithType_location_modifierFlags_timestamp_windowNumber_context_characters_charactersIgnoringModifiers_isARepeat_keyCode(
            NSEventType::FlagsChanged,
            NSPoint::new(0.0, 0.0),
            flags,
            0.0,
            0,
            None,
            ns_string!(""),
            ns_string!(""),
            false,
            code,
        )
        .expect("AppKit made no flagsChanged event")
    }

    fn page() -> (Page, impl Fn(bool) + 'static) {
        let page: Page = Rc::default();
        let p = Rc::clone(&page);
        (page, move |down| p.borrow_mut().push(down))
    }

    fn take(page: &Page) -> Vec<bool> {
        std::mem::take(&mut *page.borrow_mut())
    }

    /// Hand each event to the monitor's block, as AppKit does, and say which ones it passed on.
    fn kept_by_block(fn_talks: bool, events: &[&NSEvent]) -> (Vec<bool>, Vec<bool>) {
        talk_key::set_fn_is_talk_key(fn_talks);
        let (page, on_change) = page();
        let block = talk_key::handler(on_change);
        let passed = events
            .iter()
            .map(|e| {
                let ptr = NonNull::from(*e);
                let out = block.call((ptr,));
                assert!(
                    out.is_null() || out == ptr.as_ptr(),
                    "block made up an event"
                );
                !out.is_null()
            })
            .collect();
        (take(&page), passed)
    }

    /// Post `events` to the app's queue and dispatch each one as the app's run loop does.
    fn dispatch(app: &NSApplication, events: &[&NSEvent]) {
        for e in events {
            app.postEvent_atStart(e, false);
        }
        for _ in events {
            let e = app
                .nextEventMatchingMask_untilDate_inMode_dequeue(
                    NSEventMask::FlagsChanged,
                    Some(&NSDate::dateWithTimeIntervalSinceNow(5.0)),
                    // SAFETY: a static AppKit string constant.
                    unsafe { NSDefaultRunLoopMode },
                    true,
                )
                .expect("a posted event never came back from the queue");
            app.sendEvent(&e);
        }
    }

    pub fn run() {
        let fn_down = flags_changed(FN, NSEventModifierFlags::Function);
        let fn_up = flags_changed(FN, NSEventModifierFlags::empty());
        let shift_down = flags_changed(SHIFT, NSEventModifierFlags::Shift);
        let all: [&NSEvent; 3] = [&fn_down, &fn_up, &shift_down];

        // Fn as the talk key: the page hears its press and release, and AppKit gets neither, so
        // macOS's emoji picker and dictation never see Fn held in Yoke. Shift passes untouched.
        let (heard, passed) = kept_by_block(true, &all);
        assert_eq!(heard, [true, false], "Fn changes the page heard");
        assert_eq!(passed, [false, false, true], "events passed on to AppKit");
        println!("ok: with Fn as the talk key, AppKit gets only Shift and the page hears Fn");

        // Another talk key: the page still hears Fn, and AppKit gets it as macOS set it.
        let (heard, passed) = kept_by_block(false, &all);
        assert_eq!(heard, [true, false], "Fn changes the page heard");
        assert_eq!(passed, [true, true, true], "events passed on to AppKit");
        println!("ok: with another talk key, AppKit gets every modifier change");

        // Installed, the monitor hears what NSApplication dispatches from its own queue.
        let mtm = MainThreadMarker::new().expect("main() runs on the main thread");
        let app = NSApplication::sharedApplication(mtm);
        app.setActivationPolicy(NSApplicationActivationPolicy::Prohibited);
        app.finishLaunching();
        talk_key::set_fn_is_talk_key(true);
        let (page, on_change) = page();
        let monitor = talk_key::monitor(on_change).expect("AppKit refused the Fn monitor");
        dispatch(&app, &all);
        // SAFETY: `monitor` came from addLocalMonitorForEventsMatchingMask:handler:.
        unsafe { NSEvent::removeMonitor(&monitor) };
        talk_key::set_fn_is_talk_key(false);
        assert_eq!(
            take(&page),
            [true, false],
            "Fn changes the installed monitor heard"
        );
        println!("ok: the installed monitor hears Fn dispatched through NSApplication");
    }
}
