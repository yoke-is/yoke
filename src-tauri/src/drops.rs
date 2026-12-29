// Where the files dropped on Yoke's window are. The page is told a dropped file's name and bytes, and
// Attach a file goes by path. macOS's drag pasteboard holds what was last dragged in any app, so it is
// read only as macOS hands Yoke's own web view a finished drop, and what it gave is told once.

use std::sync::Mutex;
use std::time::{Duration, Instant};
use unicode_normalization::UnicodeNormalization;

/// How long after a drop its paths may be asked for: the page asks at once.
const ASKED_WITHIN: Duration = Duration::from_secs(10);

type Last = Mutex<Option<(Instant, Vec<String>)>>;
static LAST: Last = Mutex::new(None);

/// The paths of the files called `names`, in that order, if they are what was just dropped on Yoke.
/// None in a project joined from another Mac (not `hosted` here), which takes no paths.
pub fn take(hosted: bool, names: &[String]) -> Vec<Option<String>> {
    if !hosted {
        return Vec::new();
    }
    take_from(&LAST, names, Instant::now())
}

fn take_from(last: &Last, names: &[String], now: Instant) -> Vec<Option<String>> {
    let dropped = last.lock().ok().and_then(|mut l| l.take());
    let mut paths = dropped
        .filter(|(at, _)| now.duration_since(*at) < ASKED_WITHIN)
        .map_or_else(Vec::new, |(_, paths)| paths);
    // A path may spell an accent as two characters where the page has one.
    let same = |path: &str, name: &str| path.rsplit('/').next().unwrap_or("").nfc().eq(name.nfc());
    let one = |name: &String| Some(paths.remove(paths.iter().position(|p| same(p, name))?));
    names.iter().map(one).collect()
}

#[cfg(target_os = "macos")]
pub use mac::watch;

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, Bool, Imp, Sel};
    use objc2::{msg_send, sel};
    use objc2_app_kit::{NSPasteboard, NSPasteboardItem, NSPasteboardTypeFileURL};
    use objc2_foundation::NSURL;
    use std::sync::OnceLock;

    type Perform = unsafe extern "C-unwind" fn(&AnyObject, Sel, &AnyObject) -> Bool;
    static WEBKITS: OnceLock<Perform> = OnceLock::new();

    /// Note each drop macOS hands `window`'s web view, which then takes it as before. Tauri's own
    /// drop events would keep it from the page.
    pub fn watch(window: &tauri::WebviewWindow) -> tauri::Result<()> {
        // SAFETY: Tauri gives the live WKWebView, on the main thread.
        window.with_webview(|view| wrap(unsafe { &*view.inner().cast() }))
    }

    pub(super) fn wrap(view: &AnyObject) {
        let Some(method) = view.class().instance_method(sel!(performDragOperation:)) else {
            return;
        };
        // SAFETY: `Perform` is the signature AppKit gives this method.
        let webkits = unsafe { std::mem::transmute::<Imp, Perform>(method.implementation()) };
        if WEBKITS.set(webkits).is_ok() {
            unsafe { method.set_implementation(std::mem::transmute::<Perform, Imp>(performed)) };
        }
    }

    unsafe extern "C-unwind" fn performed(view: &AnyObject, sel: Sel, info: &AnyObject) -> Bool {
        // SAFETY: AppKit passes an NSDraggingInfo, whose pasteboard is this drop's.
        let board: Retained<NSPasteboard> = unsafe { msg_send![info, draggingPasteboard] };
        if let Ok(mut last) = LAST.lock() {
            *last = Some((Instant::now(), file_paths(&board)));
        }
        WEBKITS
            .get()
            .map_or(Bool::NO, |webkits| unsafe { webkits(view, sel, info) })
    }

    pub(super) fn file_paths(board: &NSPasteboard) -> Vec<String> {
        let path = |i: Retained<NSPasteboardItem>| {
            let url = i.stringForType(unsafe { NSPasteboardTypeFileURL })?;
            // Finder can name a file by its number on the disk; this gives its path.
            let url = NSURL::URLWithString(&url)?.filePathURL()?;
            Some(url.path()?.to_string())
        };
        let items = board.pasteboardItems().map(|i| i.to_vec());
        items.into_iter().flatten().filter_map(path).collect()
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, Bool, NSObject, ProtocolObject};
    use objc2::{define_class, msg_send, AllocAnyThread, DefinedClass};
    use objc2_app_kit::{NSPasteboard, NSPasteboardItem, NSPasteboardTypeFileURL};
    use objc2_foundation::{NSArray, NSString, NSURL};
    use std::path::Path;

    define_class!(
        /// Stands in for macOS's account of a drag, and for the web view it ends on.
        #[unsafe(super(NSObject))]
        #[ivars = Retained<NSPasteboard>]
        struct Drag;
        impl Drag {
            #[unsafe(method_id(draggingPasteboard))]
            fn pasteboard(&self) -> Retained<NSPasteboard> {
                self.ivars().clone()
            }
            #[unsafe(method(performDragOperation:))]
            fn perform(&self, _drag: &AnyObject) -> Bool {
                Bool::YES
            }
        }
    );

    /// A pasteboard of the test's own: the Mac's real one holds what a person last dragged.
    fn board(urls: &[Retained<NSString>]) -> Retained<NSPasteboard> {
        let items = urls.iter().map(|url| {
            let item = NSPasteboardItem::new();
            assert!(item.setString_forType(url, unsafe { NSPasteboardTypeFileURL }));
            ProtocolObject::from_retained(item)
        });
        let board = NSPasteboard::pasteboardWithUniqueName();
        board.clearContents();
        assert!(board.writeObjects(&NSArray::from_retained_slice(&items.collect::<Vec<_>>())));
        board
    }

    #[test]
    fn only_the_files_just_dropped_on_yoke_are_told_once_and_by_name() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().canonicalize().unwrap();
        let file = |name: &str| {
            std::fs::write(root.join(name), "x").unwrap();
            NSURL::fileURLWithPath(&NSString::from_str(root.join(name).to_str().unwrap()))
        };
        let board = board(&[
            file("Café.md").absoluteString().unwrap(),
            // As Finder can give it: by its number on the disk.
            file("b.pdf")
                .fileReferenceURL()
                .unwrap()
                .absoluteString()
                .unwrap(),
            file("other.txt").absoluteString().unwrap(),
            NSString::from_str("https://example.com/c.md"),
        ]);
        let names = ["b.pdf", "c.md", "Caf\u{e9}.md"].map(String::from);
        let found = |told: Vec<Option<String>>| {
            let name = |p: String| {
                Path::new(&p)
                    .file_name()
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .nfc()
                    .collect()
            };
            told.into_iter()
                .map(|p| p.map(name))
                .collect::<Vec<Option<String>>>()
        };
        let none = vec![None, None, None];
        // Dragged, but not dropped on Yoke.
        assert_eq!(take(true, &names), none);

        let drag: Retained<Drag> =
            unsafe { msg_send![super(Drag::alloc().set_ivars(board.clone())), init] };
        mac::wrap(&drag);
        let taken: Bool = unsafe { msg_send![&*drag, performDragOperation: &*drag] };
        assert!(taken.as_bool(), "the web view still gets the drop");
        let told = vec![Some("b.pdf".into()), None, Some("Caf\u{e9}.md".into())];
        assert!(take(false, &names).is_empty(), "a joined project");
        assert_eq!(found(take(true, &names)), told);
        assert_eq!(
            take(true, &["other.txt".into()]),
            [None],
            "told a second time"
        );

        let at = Instant::now();
        let last = Mutex::new(Some((at, mac::file_paths(&board))));
        assert_eq!(
            take_from(&last, &names, at + ASKED_WITHIN),
            none,
            "too late"
        );
    }
}
