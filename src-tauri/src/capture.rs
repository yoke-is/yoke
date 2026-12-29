// What the composer attaches to a message: a file the person picked, or a region of the screen
// they captured with macOS's own screencapture. Each becomes a path in the message, readable on
// the Mac where the project's agents run.

use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::exec::{self, Spec};
use crate::store::Project;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{self, Read};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// The most a file sent to another Mac may be; it travels inside an ssh command.
pub const MAX_REMOTE: u64 = 20 << 20;

/// How long the person has to drag out a region before the capture gives up.
const PICK_TIMEOUT: Duration = Duration::from_secs(600);

/// The key that captures a region from any app into the message box on screen. macOS keeps
/// ⌘⇧3, ⌘⇧4, ⌘⇧5 and ⌘⇧6 for its own screenshots; ⌘⇧2 is free there and in Yoke.
pub const ANYWHERE_KEY: &str = "Command+Shift+2";
/// What the window is told when that key is pressed: take a screenshot for the project on screen.
pub const ANYWHERE_EVENT: &str = "capture-anywhere";

/// Whether the key brings Yoke forward before the window hears it: a capture that can't run
/// (stopped, or no Screen Recording) has to be explained where the person can see it. One that
/// can runs with Yoke left where it is, and Yoke comes forward once it's done.
pub fn forward_first(stopped: bool, access: &str) -> bool {
    stopped || access == "not_granted"
}

/// Whether Yoke, left where it was for a capture, comes forward once it's done: unless the
/// person cancelled. A window that stepped aside always comes back (`Comeback`).
pub fn forward_unless_cancelled(shot: &Result<Shot>) -> bool {
    !matches!(shot, Ok(Shot::Cancelled))
}

/// Brings a window that stepped aside back when dropped, however the capture ends: with a
/// picture, an error, a panic, or the call abandoned.
pub struct Comeback<F: FnMut()>(Option<F>);

impl<F: FnMut()> Comeback<F> {
    pub fn new(stepped_aside: bool, back: F) -> Self {
        Self(stepped_aside.then_some(back))
    }
}

impl<F: FnMut()> Drop for Comeback<F> {
    fn drop(&mut self) {
        if let Some(back) = self.0.as_mut() {
            back();
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Attachment {
    /// Where the project's agents can read it.
    pub path: String,
    /// What the composer calls it.
    pub name: String,
    /// A small PNG of an image (a PDF's first page), as a data URL, for the composer to show;
    /// none for other files.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumb: Option<String>,
    /// A readable PNG stored with the chat message, independent of the picked file.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    /// A text file's words, for a message that carries the file inside it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

/// The longest side of a thumbnail in pixels: sharp at the composer's size on a Retina screen.
const THUMB_PX: u32 = 160;
/// A thumbnail bigger than this isn't worth carrying to the UI.
const THUMB_MAX: usize = 256 << 10;
/// Files sips draws a picture of: images, and a PDF's first page.
const PICTURED_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "heic", "webp", "avif", "tif", "tiff", "bmp", "pdf",
];

/// A small PNG of `file` (a PDF's first page) as a data URL when macOS's sips can read it; None otherwise.
fn thumbnail(file: &Path) -> Option<String> {
    thumbnail_in(file, &private_dir("yoke-thumbs").ok()?)
}

/// `thumbnail`, made in `dir` and deleted from it once read.
fn thumbnail_in(file: &Path, dir: &Path) -> Option<String> {
    image_in(file, dir, THUMB_PX, THUMB_MAX, "png", None, &|| false)
}

/// Whose file a Library preview draws, and whether the host asked to see it.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Drawn {
    /// The host added it on this Mac.
    Own,
    /// Someone else did, and the host pressed Preview.
    Asked,
    /// Someone else did, and its card came into view.
    Unasked,
}

/// The most pixels of someone else's image drawn unasked. A small file can unpack to
/// gigabytes; this is above a 48-megapixel phone photo and takes about 256 MB.
const UNASKED_PIXELS: u64 = 64_000_000;

/// What sips may do with someone else's file: read it and write the picture in the folder
/// `DIR`, and open nothing else of the person's, nor the network. `mapdb` names file types,
/// without which sips crashes on an AVIF.
///
/// The last two rules are the exception: sips insists on a scratch file in the person's own
/// temporary folder, written as `.<UUID>-<letters and digits>` (four on macOS 26, six on 27)
/// and renamed to `<UUID>`. So it can also read or replace another app's file there whose whole
/// name is a UUID. [`sips`] puts the pattern in for `UUID`.
const SIPS_SANDBOX: &str = r##"(version 1)
(deny default)
(import "system.sb")
(allow process-exec (literal "/usr/bin/sips"))
(allow file-read-metadata)
(allow mach-lookup (global-name "com.apple.lsd.mapdb"))
(allow file-read* (literal "/usr/bin/sips") (subpath (param "DIR")))
(allow file-write* (subpath (param "DIR")))
(allow file-write* (regex #"^/private/var/folders/[^/]+/[^/]+/T/\.UUID-[0-9A-Za-z]+$"))
(allow file-read* file-write-create file-write-unlink (require-all (vnode-type REGULAR-FILE) (regex #"^/private/var/folders/[^/]+/[^/]+/T/UUID$")))
"##;

/// Runs sips, held to the folder `only` (its real path) by [`SIPS_SANDBOX`] when given.
fn sips(
    args: Vec<String>,
    only: Option<&Path>,
    give_up: &dyn Fn() -> bool,
) -> Option<exec::Output> {
    let (program, args) = match only {
        None => ("/usr/bin/sips", args),
        Some(dir) => {
            let uuid = [8, 4, 4, 4, 12].map(|n| "[0-9A-F]".repeat(n)).join("-");
            let mut held = vec![
                "-D".to_string(),
                format!("DIR={}", dir.to_str()?),
                "-p".into(),
                SIPS_SANDBOX.replace("UUID", &uuid),
                "/usr/bin/sips".into(),
            ];
            held.extend(args);
            ("/usr/bin/sandbox-exec", held)
        }
    };
    exec::run_until(
        Spec {
            program,
            args: &args,
            cwd: Path::new("/"),
            path: "/usr/bin:/bin",
            stdin: None,
            timeout: Duration::from_secs(10),
        },
        give_up,
    )
    .ok()?
    .filter(exec::Output::success)
}

/// An image's width and height, read from its header. None for a PDF, whose size sips gives in
/// fractions of a point, whatever the file is called.
fn pixel_size(file: &Path, only: Option<&Path>, give_up: &dyn Fn() -> bool) -> Option<(u32, u32)> {
    let args = ["-g", "pixelWidth", "-g", "pixelHeight"].map(String::from);
    let args = args.into_iter().chain([file.to_str()?.to_string()]);
    let said = sips(args.collect(), only, give_up)?.stdout;
    let side = |name: &str| {
        said.lines()
            .find_map(|line| line.trim().strip_prefix(name)?.parse().ok())
    };
    Some((side("pixelWidth: ")?, side("pixelHeight: ")?))
}

/// A Library card's image or first PDF page, drawn locally. Even across windows, only one
/// automatic preview runs at a time.
pub(crate) fn library_preview(
    source: fs::File,
    ext: &str,
    drawn: Drawn,
    give_up: &dyn Fn() -> bool,
) -> Option<String> {
    static RENDERING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let ext = ext.to_ascii_lowercase();
    if !PICTURED_EXTS.contains(&ext.as_str()) || give_up() {
        return None;
    }
    let _rendering = RENDERING.lock().unwrap_or_else(|e| e.into_inner());
    if give_up() {
        return None;
    }
    // The saved file can have an arbitrary suffix. Give sips a private, correctly named copy
    // of the already opened file so it can't follow a replaced Library entry.
    let dir = tempfile::tempdir_in(private_dir("yoke-thumbs").ok()?).ok()?;
    // The sandbox knows files by their real path.
    let folder = dir.path().canonicalize().ok()?;
    let path = folder.join(format!("source.{ext}"));
    let mut input = fs::File::create(&path).ok()?;
    let limit = crate::library::MAX_BYTES as u64;
    let copied = io::copy(&mut source.take(limit + 1), &mut input).ok()?;
    drop(input);
    if !(1..=limit).contains(&copied) {
        return None;
    }
    let only = (drawn != Drawn::Own).then_some(folder.as_path());
    if drawn == Drawn::Unasked {
        let (width, height) = pixel_size(&path, only, give_up)?;
        if u64::from(width) * u64::from(height) > UNASKED_PIXELS {
            return None;
        }
    }
    image_in(&path, &folder, 640, 2 << 20, "png", only, give_up)
}

/// `file` as a `format` ("png" or "jpeg") data URL at most `pixels` on its longest side, if
/// that is at most `max_bytes` before encoding. `only`: see [`sips`]. None, the run cut short,
/// once `give_up` says so.
fn image_in(
    file: &Path,
    dir: &Path,
    pixels: u32,
    max_bytes: usize,
    format: &str,
    only: Option<&Path>,
    give_up: &dyn Fn() -> bool,
) -> Option<String> {
    use base64::Engine;
    let ext = file.extension()?.to_str()?.to_ascii_lowercase();
    if !PICTURED_EXTS.contains(&ext.as_str()) || give_up() {
        return None;
    }
    let out = dir.join(format!("{}.{format}", ulid::Ulid::new()));
    let mut args = vec![
        "-Z".to_string(),
        pixels.to_string(),
        "-s".into(),
        "format".into(),
        format.into(),
    ];
    if format == "jpeg" {
        args.extend(["-s".into(), "formatOptions".into(), "70".into()]);
    }
    args.extend([
        file.to_string_lossy().into_owned(),
        "--out".into(),
        out.to_string_lossy().into_owned(),
    ]);
    let ran = sips(args, only, give_up);
    let mut bytes = Vec::new();
    let read = fs::File::open(&out)
        .and_then(|file| file.take(max_bytes as u64 + 1).read_to_end(&mut bytes));
    let _ = fs::remove_file(&out);
    if read.is_err() || ran.is_none() || bytes.is_empty() || bytes.len() > max_bytes {
        return None;
    }
    Some(format!(
        "data:image/{format};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

/// `data` (a `data:image/<kind>;base64,` URL) made smaller: the first of PNG, then JPEG, at
/// each of `sides` (longest side in pixels) whose data URL is at most `max` bytes, tried until
/// `give_up` says so.
pub fn shrink(data: &str, sides: &[u32], max: usize, give_up: &dyn Fn() -> bool) -> Option<String> {
    use base64::Engine;
    let (kind, b64) = data.strip_prefix("data:image/")?.split_once(";base64,")?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
    let dir = private_dir("yoke-images").ok()?;
    let file = dir.join(format!("{}.{kind}", ulid::Ulid::new()));
    if fs::write(&file, bytes).is_err() {
        let _ = fs::remove_file(&file);
        return None;
    }
    // The data URL's prefix is at most 23 bytes; base64 spends 4 for every 3.
    let limit = max.saturating_sub(23) / 4 * 3;
    let small = sides.iter().find_map(|&px| {
        ["png", "jpeg"]
            .into_iter()
            .find_map(|format| image_in(&file, &dir, px, limit, format, None, give_up))
    });
    let _ = fs::remove_file(&file);
    small
}

/// A readable preview, reducing dimensions if a lossless PNG is too large.
fn message_preview(file: &Path) -> Option<String> {
    let ext = file.extension()?.to_str()?.to_ascii_lowercase();
    if !PICTURED_EXTS.contains(&ext.as_str()) {
        return None;
    }
    let (width, height) = pixel_size(file, None, &|| false)?;
    let longest = width.max(height);
    let dir = private_dir("yoke-images").ok()?;
    let mut sizes = [1600, 800, 400].map(|px| px.min(longest)).to_vec();
    sizes.dedup();
    sizes
        .into_iter()
        .find_map(|px| image_in(file, &dir, px, 4 << 20, "png", None, &|| false))
}

/// Keep a small preview even when the larger conversion cannot be produced.
fn previews(file: &Path) -> (Option<String>, Option<String>) {
    let thumb = thumbnail(file);
    let image = message_preview(file).or_else(|| thumb.clone());
    (thumb, image)
}

/// The longest side of a PDF page in the viewer, in pixels: sharp at the viewer's width.
const PAGE_PX: u32 = 1400;
/// The most pages one call draws; the viewer asks for the next ones as the person scrolls.
pub const PAGES_AT_ONCE: u32 = 4;
/// A drawn page bigger than this isn't sent to the window.
const PAGE_MAX: usize = 4 << 20;
/// A page whose PNG is bigger than this (a scan or photo) is sent as a JPEG instead.
const PNG_MAX: usize = 2 << 20;

/// Draws pages `from`..`from + count` of the PDF `argv[0]` into folder `argv[1]`, `argv[2]`
/// pixels on the longest side, as it shows (rotated), and prints the page count. Each page is
/// `<index>.png`, or `<index>.jpg` when its PNG would be over `argv[5]` bytes (a scan or photo).
const PDF_PAGES_JS: &str = r#"
ObjC.import('Quartz');
ObjC.import('AppKit');
function run(argv) {
  const [file, dir, px, from, count, max] = argv;
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(file));
  if (doc.isNil()) throw new Error('not a PDF');
  if (doc.isLocked) throw new Error('locked');
  const total = doc.pageCount;
  const last = Math.min(total, Number(from) + Number(count));
  for (let i = Number(from); i < last; i++) {
    const page = doc.pageAtIndex(i);
    const box = page.boundsForBox($.kPDFDisplayBoxCropBox);
    const turned = Math.abs(page.rotation) % 180 === 90;
    const w = turned ? box.size.height : box.size.width;
    const h = turned ? box.size.width : box.size.height;
    const s = Number(px) / Math.max(w, h, 1);
    const size = $.NSMakeSize(Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s)));
    const rep = $.NSBitmapImageRep.imageRepWithData(page.thumbnailOfSizeForBox(size, $.kPDFDisplayBoxCropBox).TIFFRepresentation);
    const png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
    if (png.length <= Number(max)) png.writeToFileAtomically(dir + '/' + i + '.png', true);
    else rep.representationUsingTypeProperties($.NSBitmapImageFileTypeJPEG, $.NSDictionary.dictionaryWithObjectForKey($.NSNumber.numberWithDouble(0.8), $.NSImageCompressionFactor)).writeToFileAtomically(dir + '/' + i + '.jpg', true);
  }
  return String(total);
}
"#;

/// Read PDFKit's selectable text a page at a time, stopping before writing oversized output.
const PDF_TEXT_JS: &str = r#"
ObjC.import('Quartz');

function limitReaderMemory() {
  ObjC.bindFunction('proc_pidinfo', ['int', ['int', 'int', 'long long', 'void *', 'int']]);
  ObjC.bindFunction('getrlimit', ['int', ['int', 'void *']]);
  ObjC.bindFunction('setrlimit', ['int', ['int', 'void *']]);
  // Darwin's 64-bit proc_taskinfo starts with pti_virtual_size. rlimit starts
  // with the soft limit, followed by the hard limit, which stays untouched.
  const PROC_PIDTASKINFO = 4;
  const RLIMIT_AS = 5;
  const taskInfoBytes = 96;
  const taskInfo = $.NSMutableData.dataWithLength(taskInfoBytes);
  const caps = $.NSMutableData.dataWithLength(16);
  const pid = $.NSProcessInfo.processInfo.processIdentifier;
  if ($.proc_pidinfo(pid, PROC_PIDTASKINFO, 0, taskInfo.mutableBytes, taskInfoBytes) !== taskInfoBytes ||
      $.getrlimit(RLIMIT_AS, caps.mutableBytes) !== 0) return false;
  const readSize = (bytes) => {
    let value = 0n;
    for (let i = 7; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]);
    return value;
  };
  // The interpreter already maps its frameworks and heap before this script runs.
  let softCap = readSize(taskInfo.mutableBytes) + 256n * 1024n * 1024n;
  const bytes = caps.mutableBytes;
  if (readSize(bytes) <= softCap) return true;
  for (let i = 0; i < 8; i++) {
    bytes[i] = Number(softCap & 255n);
    softCap >>= 8n;
  }
  return $.setrlimit(RLIMIT_AS, bytes) === 0;
}

function run(argv) {
  const [file, max] = argv;
  const limit = Number(max);
  const result = (kind, text) => JSON.stringify({kind, text});
  try {
    if (!limitReaderMemory()) return result('unavailable');
  } catch {
    return result('unavailable');
  }
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(file));
  if (doc.isNil() || doc.isLocked) return result('unreadable');
  if (!doc.allowsCopying) return result('copy_restricted');
  const pages = [];
  let size = 0;
  for (let i = 0; i < doc.pageCount; i++) {
    const page = doc.pageAtIndex(i);
    if (page.isNil()) return result('unreadable');
    // A code point fits in at most two UTF-16 units. Check before bridging to JS.
    if (Number(page.numberOfCharacters) > 2 * limit) return result('too_long');
    const text = ObjC.unwrap(page.string);
    if (!text || !text.trim()) continue;
    size += Array.from(text).length + (pages.length ? 1 : 0);
    if (size > limit) return result('too_long');
    pages.push(text);
  }
  return pages.length ? result('text', pages.join('\n')) : result('empty');
}
"#;

#[derive(Deserialize)]
#[serde(tag = "kind", content = "text", rename_all = "snake_case")]
enum PdfText {
    Text(String),
    Unavailable,
    Unreadable,
    CopyRestricted,
    TooLong,
    Empty,
}

/// Extract text from the saved local file. The child only receives its path and a length limit.
pub(crate) fn pdf_text(file: &Path, max: usize, give_up: &dyn Fn() -> bool) -> io::Result<String> {
    let unreadable = "Couldn't read that PDF. It may be damaged or password-protected.";
    let invalid = |message| io::Error::new(io::ErrorKind::InvalidInput, message);
    // PDFKit may decompress a large page before reporting its text length.
    // Serialize extraction so only one reader uses its process memory budget.
    static PDF_READER: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _reader = loop {
        if give_up() {
            return Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "PDF read stopped.",
            ));
        }
        match PDF_READER.try_lock() {
            Ok(reader) => break reader,
            Err(std::sync::TryLockError::Poisoned(error)) => break error.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) => {
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    };
    let path = file.to_str().ok_or_else(|| invalid(unreadable))?;
    let args = [
        "-l".into(),
        "JavaScript".into(),
        "-e".into(),
        PDF_TEXT_JS.into(),
        path.into(),
        max.to_string(),
    ];
    match exec::run_until(
        Spec {
            program: "/usr/bin/osascript",
            args: &args,
            cwd: Path::new("/"),
            path: "/usr/bin:/bin",
            stdin: None,
            timeout: Duration::from_secs(30),
        },
        give_up,
    ) {
        Ok(None) => Err(io::Error::new(
            io::ErrorKind::Interrupted,
            "PDF read stopped.",
        )),
        Ok(Some(out)) if out.success() => match serde_json::from_str(&out.stdout) {
            Ok(PdfText::Text(text)) => Ok(text),
            Ok(PdfText::Unavailable) => Err(invalid("Couldn't start the PDF reader.")),
            Ok(PdfText::CopyRestricted) => Err(invalid("This PDF doesn't allow copying its text.")),
            Ok(PdfText::TooLong) => Err(invalid(
                "Memory can read up to 8,000 characters from this item.",
            )),
            Ok(PdfText::Empty) => Err(invalid("This PDF has no selectable text for Memory.")),
            Ok(PdfText::Unreadable) => Err(invalid(unreadable)),
            Err(_) => Err(invalid("Yoke couldn't finish reading this PDF.")),
        },
        Ok(Some(_)) => Err(invalid("Yoke couldn't finish reading this PDF.")),
        Err(exec::ExecError::Spawn(_)) => Err(invalid("Couldn't start the PDF reader.")),
        Err(exec::ExecError::Timeout { .. }) => Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "Reading this PDF took too long.",
        )),
    }
}

/// Some pages of a PDF, drawn for the viewer.
#[derive(Debug, Serialize)]
pub struct PdfPages {
    /// How many pages the PDF has.
    pub total: u32,
    /// Pages `from` onward, each a PNG data URL.
    pub pages: Vec<String>,
}

/// Pages `from`..`from + count` (at most `PAGES_AT_ONCE`) of the PDF at `file`, drawn by macOS's
/// PDFKit. Only a `.pdf` file at an absolute path is read.
pub fn pdf_pages(file: &Path, from: u32, count: u32) -> Result<PdfPages> {
    pdf_pages_in(file, from, count, &private_dir("yoke-pdf-pages")?, PNG_MAX)
}

fn is_pdf(file: &Path) -> bool {
    file.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
}

/// `pdf_pages`, drawn in `root`; a page whose PNG is over `max` bytes comes as a JPEG.
fn pdf_pages_in(file: &Path, from: u32, count: u32, root: &Path, max: usize) -> Result<PdfPages> {
    use base64::Engine;
    if !is_pdf(file) || !file.is_absolute() {
        return Err(BridgeError::Invalid(
            "Only a PDF's pages can be shown.".into(),
        ));
    }
    let file = match fs::canonicalize(file) {
        // Checked again once resolved: a link named .pdf may lead elsewhere.
        Ok(f) if f.is_file() && is_pdf(&f) => f,
        _ => {
            return Err(BridgeError::Invalid(format!(
                "{} isn't on this Mac.",
                file.display()
            )))
        }
    };
    // Each call draws into its own folder, so two viewers never read each other's pages.
    let dir = root.join(ulid::Ulid::new().to_string());
    fs::DirBuilder::new().mode(0o700).create(&dir)?;
    let count = count.clamp(1, PAGES_AT_ONCE);
    let args = [
        "-l".to_string(),
        "JavaScript".into(),
        "-e".into(),
        PDF_PAGES_JS.into(),
        file.to_string_lossy().into_owned(),
        dir.to_string_lossy().into_owned(),
        PAGE_PX.to_string(),
        from.to_string(),
        count.to_string(),
        max.to_string(),
    ];
    let ran = exec::run(Spec {
        program: "/usr/bin/osascript",
        args: &args,
        cwd: Path::new("/"),
        path: "/usr/bin:/bin",
        stdin: None,
        timeout: Duration::from_secs(30),
    });
    // Every page asked for comes back, or the call fails: a short batch would read as the end.
    let read = |i: u32| {
        [("png", "image/png"), ("jpg", "image/jpeg")]
            .iter()
            .find_map(|(ext, kind)| {
                let bytes = fs::read(dir.join(format!("{i}.{ext}"))).ok()?;
                (!bytes.is_empty() && bytes.len() <= PAGE_MAX).then(|| {
                    format!(
                        "data:{kind};base64,{}",
                        base64::engine::general_purpose::STANDARD.encode(bytes)
                    )
                })
            })
    };
    let total = ran
        .ok()
        .filter(|r| r.success())
        .and_then(|r| r.stdout.trim().parse::<u32>().ok());
    let pages = total.and_then(|t| {
        (from..t.min(from.saturating_add(count)))
            .map(read)
            .collect::<Option<Vec<_>>>()
    });
    let _ = fs::remove_dir_all(&dir);
    match (total, pages) {
        (Some(total), Some(pages)) => Ok(PdfPages { total, pages }),
        _ => Err(BridgeError::Invalid(
            "Couldn't read that PDF. It may be damaged or password-protected.".into(),
        )),
    }
}

/// A file name safe to put in a path on another Mac: letters, digits, `.`, `-` and `_`.
pub fn safe_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .take(80)
        .collect();
    let trimmed = cleaned.trim_start_matches('.');
    if trimmed.is_empty() {
        "file".into()
    } else {
        trimmed.to_string()
    }
}

/// The most a text file inside a message may hold: a message to an agent has to stay under what one
/// command argument can on Linux (128 KiB), with what Yoke tells the agent around it.
pub const MAX_MESSAGE_TEXT: u64 = 96 << 10;

/// A picture or text file on this Mac for a message in a project joined from another Mac: it
/// travels inside the message, as a pasted one does, so `image` or `text` holds it and the path
/// stays here.
pub fn for_message(file: &Path) -> Result<Attachment> {
    let name = file
        .file_name()
        .map_or_else(|| "file".into(), |n| n.to_string_lossy().into_owned());
    if !file.is_file() {
        return Err(BridgeError::Invalid(format!(
            "{name} isn't there any more."
        )));
    }
    let mut attachment = Attachment {
        path: file.to_string_lossy().into_owned(),
        name,
        thumb: None,
        image: None,
        text: None,
    };
    if crate::library::mime_of(&attachment.path).starts_with("image/") {
        (attachment.thumb, attachment.image) = previews(file);
        if attachment.image.is_none() {
            return Err(BridgeError::Invalid(format!(
                "Couldn't read {} as a picture.",
                attachment.name
            )));
        }
    } else {
        attachment.text = Some(message_text(file, &attachment.name)?);
    }
    Ok(attachment)
}

/// The words of the text file at `file`, whatever its extension: UTF-8 with no control characters
/// but line breaks, tabs and page breaks.
fn message_text(file: &Path, name: &str) -> Result<String> {
    let mut bytes = Vec::new();
    fs::File::open(file)?
        .take(MAX_MESSAGE_TEXT + 1)
        .read_to_end(&mut bytes)?;
    let cut = bytes.len() as u64 > MAX_MESSAGE_TEXT;
    let words = match std::str::from_utf8(&bytes) {
        Ok(words) => Some(words),
        // Reading only the start can split its last character.
        Err(e) if cut && e.error_len().is_none() => {
            std::str::from_utf8(&bytes[..e.valid_up_to()]).ok()
        }
        Err(_) => None,
    };
    let words = words
        .filter(|t| {
            !t.chars()
                .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t' | '\u{c}'))
        })
        .ok_or_else(|| {
            BridgeError::Invalid(
                "Only pictures and text files can be attached in a project you joined.".into(),
            )
        })?;
    if cut {
        return Err(BridgeError::Invalid(format!(
            "{name} is too big: a message can carry about {} KB of text files.",
            MAX_MESSAGE_TEXT >> 10
        )));
    }
    let words = words.trim_start_matches('\u{feff}');
    if words.trim().is_empty() {
        return Err(BridgeError::Invalid(format!("{name} is empty.")));
    }
    Ok(words.to_string())
}

/// Make `file` readable by `project`'s agents. On this Mac that's the file where it is; for a
/// project on another Mac, a copy in that Mac's temp folder.
pub fn attach(b: &KitchenBridge, project: &Project, file: &Path) -> Result<Attachment> {
    let meta = fs::metadata(file)
        .map_err(|_| BridgeError::Invalid(format!("{} isn't there any more.", file.display())))?;
    if !meta.is_file() {
        return Err(BridgeError::Invalid(
            "Only a file can be attached, not a folder.".into(),
        ));
    }
    // The path the agents get is the resolved one, so a link can't smuggle a line break past this.
    let resolved = fs::canonicalize(file)?;
    let breaks = |c: char| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}');
    if [file, resolved.as_path()]
        .iter()
        .any(|p| p.to_string_lossy().chars().any(breaks))
    {
        return Err(BridgeError::Invalid(
            "Can't attach a file whose path has a line break or other control character.".into(),
        ));
    }
    let name = file
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".into());
    if project.is_local() {
        let (thumb, image) = previews(&resolved);
        return Ok(Attachment {
            path: resolved.to_string_lossy().into_owned(),
            name,
            thumb,
            image,
            text: None,
        });
    }
    let too_big = || {
        BridgeError::Invalid(format!(
            "{name} is too big to send to {}: at most {} MB.",
            project.kitchen.host,
            MAX_REMOTE >> 20
        ))
    };
    if meta.len() > MAX_REMOTE {
        return Err(too_big());
    }
    // Bounded by the read itself, so a file that grows after the size check can't get past it.
    let mut bytes = Vec::new();
    fs::File::open(file)?
        .take(MAX_REMOTE + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_REMOTE {
        return Err(too_big());
    }
    let k = b.kitchen_of(project)?;
    let path = b.put_temp_file(
        &k.host,
        &format!("yoke-attach-{}-{}", ulid::Ulid::new(), safe_name(&name)),
        &bytes,
    )?;
    let (thumb, image) = previews(&resolved);
    Ok(Attachment {
        path,
        name,
        thumb,
        image,
        text: None,
    })
}

/// Whether macOS lets Yoke capture the screen: "granted", "not_granted", or "unavailable"
/// off macOS. Only asks; it never shows the system prompt.
pub fn screen_access() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        #[link(name = "CoreGraphics", kind = "framework")]
        extern "C" {
            fn CGPreflightScreenCaptureAccess() -> bool;
        }
        // SAFETY: takes nothing and returns a bool.
        if unsafe { CGPreflightScreenCaptureAccess() } {
            "granted"
        } else {
            "not_granted"
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        "unavailable"
    }
}

/// Ask macOS for Screen Recording on Yoke's own behalf: the first time, macOS shows its prompt
/// and lists Yoke under Privacy & Security, Screen Recording (a capture run by screencapture
/// doesn't). Gives back the same three words as `screen_access`; a grant counts only once Yoke
/// is reopened.
pub fn request_screen_access() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        #[link(name = "CoreGraphics", kind = "framework")]
        extern "C" {
            fn CGRequestScreenCaptureAccess() -> bool;
        }
        // SAFETY: takes nothing and returns a bool.
        if unsafe { CGRequestScreenCaptureAccess() } {
            "granted"
        } else {
            "not_granted"
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        "unavailable"
    }
}

/// Yoke's own folder for screenshots, readable only by the person.
fn shots_dir() -> Result<PathBuf> {
    private_dir("yoke-shots")
}

/// A folder of Yoke's under the temp dir, readable only by the person.
pub(crate) fn private_dir(name: &str) -> Result<PathBuf> {
    let dir = std::env::temp_dir().join(name);
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)?;
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
    Ok(dir)
}

#[derive(Debug, PartialEq)]
pub enum Shot {
    Taken(PathBuf),
    Cancelled,
    /// macOS gave back only the desktop picture: Yoke lacks Screen Recording. Nothing is kept.
    Blank,
}

/// Let the person drag out a region of the screen (Esc cancels) and save it as a PNG.
pub fn take_screenshot() -> Result<Shot> {
    let shot = take_with(Path::new("/usr/sbin/screencapture"), &shots_dir()?)?;
    Ok(judge(shot, screen_access()))
}

/// The most a drawing from the composer's canvas may be.
pub const MAX_DRAWING: usize = 20 << 20;

/// Whether a drawing sent as `len` characters of base64 is bigger than `MAX_DRAWING` could
/// encode to, so it can be refused before decoding (4 characters for every 3 bytes).
pub fn drawing_too_big(len: usize) -> bool {
    len > MAX_DRAWING.div_ceil(3) * 4
}

/// Keep a drawing from the composer's canvas (PNG bytes) beside the screenshots, and give back its path.
pub fn save_drawing(png: &[u8]) -> Result<PathBuf> {
    save_drawing_in(png, &shots_dir()?)
}

fn save_drawing_in(png: &[u8], dir: &Path) -> Result<PathBuf> {
    if !png.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err(BridgeError::Invalid("A drawing must be a PNG.".into()));
    }
    if png.len() > MAX_DRAWING {
        return Err(BridgeError::Invalid(format!(
            "That drawing is too big to attach: at most {} MB.",
            MAX_DRAWING >> 20
        )));
    }
    let path = dir.join(format!("Drawing-{}.png", ulid::Ulid::new()));
    if let Err(e) = fs::write(&path, png) {
        let _ = fs::remove_file(&path);
        return Err(e.into());
    }
    Ok(path)
}

/// What a capture amounts to, given whether Yoke may capture the screen once it's done.
fn judge(shot: Option<PathBuf>, access: &str) -> Shot {
    match shot {
        None => Shot::Cancelled,
        Some(path) if access == "not_granted" => {
            let _ = fs::remove_file(&path);
            Shot::Blank
        }
        Some(path) => Shot::Taken(path),
    }
}

fn take_with(program: &Path, dir: &Path) -> Result<Option<PathBuf>> {
    let path = dir.join(format!("Screenshot-{}.png", ulid::Ulid::new()));
    // -i: pick a region or window, -x: no sound, -t png.
    let args = [
        "-i".to_string(),
        "-x".into(),
        "-t".into(),
        "png".into(),
        path.to_string_lossy().into_owned(),
    ];
    let out = exec::run(Spec {
        program: &program.to_string_lossy(),
        args: &args,
        cwd: Path::new("/"),
        path: "/usr/bin:/bin:/usr/sbin",
        stdin: None,
        timeout: PICK_TIMEOUT,
    })
    .map_err(|e| BridgeError::Failed(format!("screencapture: {e}")))?;
    let made = fs::metadata(&path).map(|m| m.len() > 0).unwrap_or(false);
    if made {
        return Ok(Some(path));
    }
    // Esc leaves no file and exits 0 (or 1 on some releases); anything else is a failure.
    if out.success() || out.code == Some(1) && out.stderr.trim().is_empty() {
        Ok(None)
    } else {
        Err(BridgeError::Failed(format!(
            "screencapture: {}",
            out.stderr.trim()
        )))
    }
}

/// Open System Settings at Privacy & Security > Screen Recording, with Yoke in its list.
pub fn open_screen_settings() -> Result<()> {
    // Without asking first, Yoke isn't in the list and there is nothing to turn on.
    if screen_access() == "not_granted" {
        request_screen_access();
    }
    let args = [
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture".to_string(),
    ];
    let out = exec::run(Spec {
        program: "/usr/bin/open",
        args: &args,
        cwd: Path::new("/"),
        path: "/usr/bin:/bin",
        stdin: None,
        timeout: Duration::from_secs(10),
    })
    .map_err(|e| BridgeError::Failed(format!("open: {e}")))?;
    if out.success() {
        Ok(())
    } else {
        Err(BridgeError::Failed(format!("open: {}", out.stderr.trim())))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[cfg(target_os = "macos")]
    #[test]
    fn held_sips_reads_and_writes_only_its_folder() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let dir = root.join("held");
        fs::create_dir(&dir).unwrap();
        let png = include_bytes!("../icons/32x32.png");
        fs::write(dir.join("in.png"), png).unwrap();
        fs::write(root.join("outside.png"), png).unwrap();
        let draw = |from: &Path, to: &Path| {
            let args = ["-s", "format", "png"].map(String::from).into_iter();
            let paths = [from.to_str().unwrap(), "--out", to.to_str().unwrap()].map(String::from);
            sips(args.chain(paths).collect(), Some(&dir), &|| false);
            to.exists()
        };
        assert!(draw(&dir.join("in.png"), &dir.join("out.png")));
        assert!(!draw(&root.join("outside.png"), &dir.join("leak.png")));
        assert!(!draw(&dir.join("in.png"), &root.join("escape.png")));

        // sips's scratch file ends in four characters on macOS 26 and six on 27.
        let temp = std::env::temp_dir().canonicalize().unwrap();
        for (end, open) in [("Ab1d", true), ("Ab1dE2", true), ("Ab.png", false)] {
            let id = format!("0B9C4E5A-1111-4222-8333-4444{:08X}", std::process::id());
            let scratch = temp.join(format!(".{id}-{end}"));
            let drew = draw(&dir.join("in.png"), &scratch);
            let _ = fs::remove_file(&scratch);
            assert_eq!(drew, open, "{end}");
        }

        // Beside sips's scratch file, another app's file stays closed to it.
        let beside = tempfile::Builder::new()
            .prefix("0B9C4E5A-1111-4222-8333-444455556666-")
            .tempfile()
            .unwrap();
        let kept = include_bytes!("../icons/128x128.png");
        fs::write(beside.path(), kept).unwrap();
        let beside = beside.path().canonicalize().unwrap();
        assert!(!draw(&beside, &dir.join("beside.png")));
        draw(&dir.join("in.png"), &beside);
        assert!(fs::read(&beside).unwrap() == kept);
    }

    #[test]
    fn the_anywhere_key_is_command_shift_2_and_clashes_with_no_other_key() {
        use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};
        let key: Shortcut = ANYWHERE_KEY.parse().unwrap();
        assert_eq!(
            key,
            Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::Digit2)
        );
        let stop: Shortcut = crate::stop::GLOBAL_KEY.parse().unwrap();
        assert_ne!(key, stop);
        // macOS's own screenshot keys.
        for own in [Code::Digit3, Code::Digit4, Code::Digit5, Code::Digit6] {
            assert_ne!(
                key,
                Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), own)
            );
        }
        let window: Vec<_> = crate::shortcuts::table()
            .into_iter()
            .filter(|s| s.id != "screenshot")
            .filter_map(|s| s.accel.parse::<Shortcut>().ok().map(|k| (s.id, k)))
            .collect();
        assert!(
            window.len() > 20,
            "the window's keys parse: {}",
            window.len()
        );
        for (id, k) in window {
            assert_ne!(key, k, "{id} already uses it");
        }
    }

    #[test]
    fn the_window_lists_the_anywhere_key_as_the_same_key() {
        let s = crate::shortcuts::table()
            .into_iter()
            .find(|s| s.id == "screenshot")
            .expect("listed on the shortcut sheet");
        let listed: tauri_plugin_global_shortcut::Shortcut = s.accel.parse().unwrap();
        assert_eq!(listed, ANYWHERE_KEY.parse().unwrap());
        assert!(
            s.menu.is_none(),
            "a menu item would claim the key in Yoke only"
        );
    }

    #[test]
    fn the_key_brings_yoke_forward_first_only_for_a_capture_that_cannot_run() {
        assert!(forward_first(true, "granted"), "stopped");
        assert!(forward_first(false, "not_granted"));
        assert!(forward_first(true, "not_granted"));
        assert!(!forward_first(false, "granted"));
        assert!(!forward_first(false, "unavailable"));
    }

    #[test]
    fn a_window_that_stepped_aside_comes_back_even_when_the_capture_panics() {
        use std::cell::Cell;
        let back = Cell::new(0);
        drop(Comeback::new(true, || back.set(back.get() + 1)));
        assert_eq!(back.get(), 1);
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _back = Comeback::new(true, || back.set(back.get() + 1));
            panic!("screencapture went away");
        }));
        assert!(panicked.is_err());
        assert_eq!(back.get(), 2, "brought back while unwinding");
        drop(Comeback::new(false, || back.set(back.get() + 1)));
        assert_eq!(
            back.get(),
            2,
            "a window that didn't step aside isn't touched"
        );
    }

    #[test]
    fn yoke_comes_forward_after_a_capture_unless_cancelled_from_another_app() {
        let taken = || Ok(Shot::Taken(PathBuf::from("/t/a.png")));
        assert!(forward_unless_cancelled(&taken()));
        assert!(forward_unless_cancelled(&Ok(Shot::Blank)));
        assert!(forward_unless_cancelled(&Err(BridgeError::Failed(
            "screencapture: x".into()
        ))));
        assert!(!forward_unless_cancelled(&Ok(Shot::Cancelled)));
    }

    #[test]
    fn a_name_for_another_mac_keeps_only_safe_characters() {
        assert_eq!(safe_name("Screen Shot 1.png"), "Screen_Shot_1.png");
        assert_eq!(safe_name("../../etc/passwd"), "_.._etc_passwd");
        assert_eq!(safe_name("$(rm -rf ~).txt"), "__rm_-rf___.txt");
        assert_eq!(safe_name(".."), "file");
        assert_eq!(safe_name(&"a".repeat(200)).len(), 80);
    }

    /// A stand-in for screencapture: writes `content` to its last argument, or nothing.
    fn fake(dir: &Path, script: &str) -> PathBuf {
        let p = dir.join("screencapture");
        fs::write(&p, format!("#!/bin/sh\n{script}\n")).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        p
    }

    #[test]
    fn a_picked_region_comes_back_as_a_png_path() {
        let d = tempfile::tempdir().unwrap();
        let prog = fake(d.path(), r#"for a; do last=$a; done; printf PNG > "$last""#);
        let got = take_with(&prog, d.path()).unwrap().expect("a picture");
        assert_eq!(got.parent(), Some(d.path()));
        assert!(got.to_string_lossy().ends_with(".png"));
        assert_eq!(fs::read(&got).unwrap(), b"PNG");
    }

    #[test]
    fn esc_cancels_without_an_error() {
        let d = tempfile::tempdir().unwrap();
        assert_eq!(
            take_with(&fake(d.path(), "exit 0"), d.path()).unwrap(),
            None
        );
        assert_eq!(
            take_with(&fake(d.path(), "exit 1"), d.path()).unwrap(),
            None
        );
    }

    #[test]
    fn a_capture_that_fails_says_so() {
        let d = tempfile::tempdir().unwrap();
        let e = take_with(
            &fake(d.path(), "echo 'could not create image' >&2; exit 1"),
            d.path(),
        )
        .unwrap_err();
        assert!(e.to_string().contains("could not create image"), "{e}");
    }

    #[test]
    fn a_link_to_a_file_with_a_line_break_in_its_name_is_refused() {
        let rig = Rig::new();
        let here = rig.project(LOCAL, "chef", "/work/chef");
        let d = tempfile::tempdir().unwrap();
        let target = d.path().join("evil\nrm -rf ~.txt");
        fs::write(&target, "x").unwrap();
        let link = d.path().join("notes.txt");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(matches!(
            attach(&rig.bridge, &here, &link),
            Err(BridgeError::Invalid(_))
        ));
        // A link to an ordinary file is fine, and the agents get the file it points to.
        let plain = d.path().join("plain.txt");
        fs::write(&plain, "x").unwrap();
        let ok = d.path().join("ok.txt");
        std::os::unix::fs::symlink(&plain, &ok).unwrap();
        let a = attach(&rig.bridge, &here, &ok).unwrap();
        assert_eq!(Path::new(&a.path), fs::canonicalize(&plain).unwrap());
    }

    #[test]
    fn a_shot_taken_without_screen_recording_is_deleted() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("s.png");
        fs::write(&p, "PNG").unwrap();
        assert_eq!(judge(Some(p.clone()), "not_granted"), Shot::Blank);
        assert!(!p.exists());
        fs::write(&p, "PNG").unwrap();
        assert_eq!(judge(Some(p.clone()), "granted"), Shot::Taken(p.clone()));
        assert!(p.exists());
        assert_eq!(judge(None, "not_granted"), Shot::Cancelled);
    }

    #[test]
    fn screenshots_live_in_a_folder_only_the_person_can_read() {
        let dir = shots_dir().unwrap();
        let mode = fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);
    }

    use crate::bridge::tests::Rig;
    use crate::store::LOCAL;

    #[test]
    fn a_file_on_this_mac_is_attached_where_it_is() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("notes.txt");
        fs::write(&f, "hi").unwrap();
        let a = attach(&rig.bridge, &p, &f).unwrap();
        assert_eq!(a.name, "notes.txt");
        assert_eq!(Path::new(&a.path), fs::canonicalize(&f).unwrap());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn an_image_comes_with_a_thumbnail_and_other_files_without() {
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD;
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let d = tempfile::tempdir().unwrap();
        let png = d.path().join("dot.png");
        // A 1x1 PNG.
        fs::write(&png, b64.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==").unwrap()).unwrap();
        let attachment = attach(&rig.bridge, &p, &png).unwrap();
        let saved = serde_json::to_value(&attachment).unwrap();
        assert!(saved["image"]
            .as_str()
            .unwrap()
            .starts_with("data:image/png;base64,"));
        let image = b64
            .decode(
                saved["image"]
                    .as_str()
                    .unwrap()
                    .strip_prefix("data:image/png;base64,")
                    .unwrap(),
            )
            .unwrap();
        assert_eq!(&image[16..24], &[0, 0, 0, 1, 0, 0, 0, 1]);
        let thumb = attach(&rig.bridge, &p, &png)
            .unwrap()
            .thumb
            .expect("a thumbnail");
        let bytes = b64
            .decode(
                thumb
                    .strip_prefix("data:image/png;base64,")
                    .expect("a PNG data URL"),
            )
            .unwrap();
        assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n");
        // Not an image, or not one sips can read: a plain chip.
        let txt = d.path().join("notes.txt");
        fs::write(&txt, "hi").unwrap();
        let fake = d.path().join("fake.png");
        fs::write(&fake, b"PNG bytes").unwrap();
        for f in [&txt, &fake] {
            assert_eq!(
                attach(&rig.bridge, &p, f).unwrap().thumb,
                None,
                "{}",
                f.display()
            );
        }
        // Made in its own folder, and gone from it once read.
        let own = tempfile::tempdir().unwrap();
        assert!(thumbnail_in(&png, own.path()).is_some());
        assert!(thumbnail_in(&fake, own.path()).is_none());
        assert_eq!(fs::read_dir(own.path()).unwrap().count(), 0);
    }

    /// A PDF with two blank pages, 200x100 and 100x200 points.
    #[cfg(target_os = "macos")]
    const TWO_PAGES: &str = "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]>>endobj\n4 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n";

    /// Width and height from a PNG data URL's header.
    #[cfg(target_os = "macos")]
    fn png_size(url: &str) -> (u32, u32) {
        use base64::Engine;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(
                url.strip_prefix("data:image/png;base64,")
                    .expect("a PNG data URL"),
            )
            .unwrap();
        assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n");
        let n = |at: usize| u32::from_be_bytes(bytes[at..at + 4].try_into().unwrap());
        (n(16), n(20))
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_picture_for_a_joined_project_comes_with_itself_for_the_message() {
        use base64::Engine;
        let d = tempfile::tempdir().unwrap();
        let png = d.path().join("shot.png");
        let dot = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
        fs::write(
            &png,
            base64::engine::general_purpose::STANDARD
                .decode(dot)
                .unwrap(),
        )
        .unwrap();
        let a = for_message(&png).unwrap();
        assert_eq!(a.name, "shot.png");
        assert_eq!(
            png_size(a.image.as_deref().expect("the picture itself")),
            (1, 1)
        );
    }

    #[test]
    fn a_text_file_for_a_joined_project_comes_with_its_words_for_the_message() {
        let d = tempfile::tempdir().unwrap();
        for (name, bytes, words) in [
            (
                "launch plan.md",
                "# Plan\n\n- café ✓\n",
                "# Plan\n\n- café ✓\n",
            ),
            ("notes.TXT", "a\tb\r\nc\u{c}", "a\tb\r\nc\u{c}"),
            ("data.csv", "\u{feff}a,b\n1,2", "a,b\n1,2"),
            ("Makefile", "all:\n\ttrue\n", "all:\n\ttrue\n"),
        ] {
            let file = d.path().join(name);
            fs::write(&file, bytes).unwrap();
            let a = for_message(&file).unwrap();
            assert_eq!((a.name.as_str(), a.text.as_deref()), (name, Some(words)));
            assert_eq!((a.thumb, a.image), (None, None));
        }
        let full = d.path().join("full.md");
        fs::write(&full, "x".repeat(MAX_MESSAGE_TEXT as usize)).unwrap();
        assert!(for_message(&full).is_ok());
        // Past the limit it says so, also when the limit falls inside a character.
        for long in [
            "x".repeat(MAX_MESSAGE_TEXT as usize + 1),
            "€".repeat(40_000),
        ] {
            fs::write(&full, long).unwrap();
            let refused = for_message(&full).unwrap_err().to_string();
            assert!(refused.contains("full.md is too big"), "{refused}");
        }
    }

    #[test]
    fn a_joined_project_takes_only_a_picture_or_text_that_is_there() {
        let d = tempfile::tempdir().unwrap();
        let refused = |name: &str, bytes: &[u8]| {
            let file = d.path().join(name);
            fs::write(&file, bytes).unwrap();
            for_message(&file).unwrap_err().to_string()
        };
        // What a file is called doesn't make it text.
        for (name, bytes) in [
            ("Report.pdf", &b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n%%EOF\n"[..]),
            ("tool.md", &b"\x7fELF\x02\x00\x00"[..]),
        ] {
            let said = refused(name, bytes);
            assert!(said.contains("Only pictures and text files"), "{said}");
        }
        assert!(refused("blank.md", b" \n").contains("blank.md is empty"));
        for gone in ["gone.png", "gone.md"] {
            let said = for_message(&d.path().join(gone)).unwrap_err().to_string();
            assert!(said.contains("isn't there any more"), "{said}");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_pdf_comes_with_a_picture_of_its_first_page() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let d = tempfile::tempdir().unwrap();
        let pdf = d.path().join("Report.PDF");
        fs::write(&pdf, TWO_PAGES).unwrap();
        let a = attach(&rig.bridge, &p, &pdf).unwrap();
        // The first page is the wide one.
        let (w, h) = png_size(a.thumb.as_deref().expect("a thumbnail"));
        assert_eq!((w, h), (THUMB_PX, THUMB_PX / 2));
        let (w, h) = png_size(a.image.as_deref().expect("a picture for the message"));
        assert!(w > h, "{w}x{h}");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_pdf_is_drawn_a_few_pages_at_a_time() {
        let d = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        let pdf = d.path().join("two.pdf");
        fs::write(&pdf, TWO_PAGES).unwrap();
        let all = pdf_pages_in(&pdf, 0, 10, root.path(), PNG_MAX).unwrap();
        assert_eq!(all.total, 2);
        let sizes: Vec<_> = all.pages.iter().map(|p| png_size(p)).collect();
        assert_eq!(sizes, [(PAGE_PX, PAGE_PX / 2), (PAGE_PX / 2, PAGE_PX)]);
        let rest = pdf_pages_in(&pdf, 1, 1, root.path(), PNG_MAX).unwrap();
        assert_eq!((rest.total, rest.pages.len()), (2, 1));
        assert_eq!(png_size(&rest.pages[0]), (PAGE_PX / 2, PAGE_PX));
        assert!(pdf_pages_in(&pdf, 2, 4, root.path(), PNG_MAX)
            .unwrap()
            .pages
            .is_empty());
        // Not a PDF, not there, or not readable as one: an error, never pages.
        let txt = d.path().join("notes.txt");
        fs::write(&txt, TWO_PAGES).unwrap();
        let broken = d.path().join("broken.pdf");
        fs::write(&broken, "not a pdf").unwrap();
        // A link named .pdf to a file that isn't one (here holding PDF bytes, so only the name check stops it).
        let link = d.path().join("link.pdf");
        std::os::unix::fs::symlink(&txt, &link).unwrap();
        // A relative path that does lead to the real PDF from here.
        let depth = std::env::current_dir().unwrap().components().count() - 1;
        let relative = PathBuf::from("../".repeat(depth)).join(pdf.strip_prefix("/").unwrap());
        assert_eq!(
            fs::canonicalize(&relative).unwrap(),
            fs::canonicalize(&pdf).unwrap()
        );
        for f in [
            txt,
            d.path().join("gone.pdf"),
            broken,
            d.path().to_path_buf(),
            link,
            relative,
        ] {
            assert!(
                pdf_pages_in(&f, 0, 1, root.path(), PNG_MAX).is_err(),
                "{}",
                f.display()
            );
        }
        // Each call's pages are gone once read.
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_pdf_page_is_drawn_as_it_shows_and_a_heavy_one_as_a_jpeg() {
        use base64::Engine;
        let d = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        // A wide page turned a quarter: it shows tall.
        let turned = d.path().join("turned.pdf");
        fs::write(
            &turned,
            TWO_PAGES.replace("/MediaBox[0 0 200 100]", "/MediaBox[0 0 200 100]/Rotate 90"),
        )
        .unwrap();
        let got = pdf_pages_in(&turned, 0, 1, root.path(), PNG_MAX).unwrap();
        assert_eq!(png_size(&got.pages[0]), (PAGE_PX / 2, PAGE_PX));
        // Over the PNG limit: every page still comes, as a JPEG.
        let pdf = d.path().join("two.pdf");
        fs::write(&pdf, TWO_PAGES).unwrap();
        let heavy = pdf_pages_in(&pdf, 0, 4, root.path(), 1).unwrap();
        assert_eq!(heavy.pages.len(), 2);
        for page in &heavy.pages {
            let jpeg = base64::engine::general_purpose::STANDARD
                .decode(
                    page.strip_prefix("data:image/jpeg;base64,")
                        .expect("a JPEG data URL"),
                )
                .unwrap();
            assert_eq!(&jpeg[..3], b"\xff\xd8\xff");
        }
    }

    #[test]
    fn a_drawing_is_kept_as_a_png_and_anything_else_is_refused() {
        let d = tempfile::tempdir().unwrap();
        let png = b"\x89PNG\r\n\x1a\nrest";
        let path = save_drawing_in(png, d.path()).unwrap();
        assert!(path.starts_with(d.path()));
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        assert!(
            name.starts_with("Drawing-") && name.ends_with(".png"),
            "{name}"
        );
        assert_eq!(fs::read(&path).unwrap(), png);
        assert!(save_drawing_in(b"<svg/>", d.path()).is_err());
        let mut big = png.to_vec();
        big.resize(MAX_DRAWING + 1, 0);
        assert!(save_drawing_in(&big, d.path()).is_err());
        assert_eq!(fs::read_dir(d.path()).unwrap().count(), 1);
    }

    #[test]
    fn an_oversize_drawing_is_refused_before_decoding() {
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD;
        let largest = b64.encode(vec![0u8; MAX_DRAWING]).len();
        assert!(!drawing_too_big(largest));
        assert!(drawing_too_big(largest + 1));
    }

    #[test]
    fn a_file_for_another_mac_goes_there_as_a_copy() {
        let rig = Rig::new();
        let p = rig.project("box", "chef", "/work/chef");
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("Screen Shot.png");
        fs::write(&f, b"PNG bytes").unwrap();
        let a = attach(&rig.bridge, &p, &f).unwrap();
        assert_eq!(a.name, "Screen Shot.png");
        assert!(
            a.path.contains("/yoke-attach-") && a.path.ends_with("-Screen_Shot.png"),
            "{}",
            a.path
        );
        assert_ne!(Path::new(&a.path), f);
        assert_eq!(fs::read(&a.path).unwrap(), b"PNG bytes");
        fs::remove_file(&a.path).unwrap();
    }

    #[test]
    fn folders_missing_files_and_big_files_for_another_mac_are_refused() {
        let rig = Rig::new();
        let here = rig.project(LOCAL, "chef", "/work/chef");
        let there = rig.project("box", "chef", "/work/chef");
        let d = tempfile::tempdir().unwrap();
        assert!(matches!(
            attach(&rig.bridge, &here, d.path()),
            Err(BridgeError::Invalid(_))
        ));
        assert!(matches!(
            attach(&rig.bridge, &here, &d.path().join("gone")),
            Err(BridgeError::Invalid(_))
        ));
        let big = d.path().join("big.bin");
        fs::File::create(&big)
            .unwrap()
            .set_len(MAX_REMOTE + 1)
            .unwrap();
        assert!(matches!(
            attach(&rig.bridge, &there, &big),
            Err(BridgeError::Invalid(_))
        ));
        let odd = d.path().join("a\nb.txt");
        fs::write(&odd, "x").unwrap();
        assert!(matches!(
            attach(&rig.bridge, &here, &odd),
            Err(BridgeError::Invalid(_))
        ));
        // On this Mac the file isn't copied, so its size doesn't matter.
        assert!(attach(&rig.bridge, &here, &big).is_ok());
    }

    #[test]
    fn screen_access_is_one_of_three_words() {
        assert!(["granted", "not_granted", "unavailable"].contains(&screen_access()));
    }
}
