//! The on-device speech models: Silero VAD and Parakeet-TDT 0.6b v2 (int8), as sherpa-onnx's
//! author publishes them. Yoke carries the first (644 KB) and downloads the second once. Both are
//! kept in app support and checked against pinned sizes and SHA-256 digests.
//!
//! Two levels of checking:
//! - as a file downloads, its SHA-256 is checked; once all are in place a marker file records that;
//! - before every load, sizes are checked (cheap). A truncated .onnx makes ONNX Runtime throw a
//!   C++ exception across the FFI boundary, which aborts the process, so nothing reaches the
//!   runtime without passing this.
//!
//! The pinned download and checks themselves live in `crate::pinned`.

use crate::pinned::{check_pinned, check_size, download, DownloadError, Pinned};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// The address names a commit, so what it serves can't change. sherpa-onnx's GitHub release of the
/// same model can: its archive was replaced under the same name on 2026-12-25, with the encoder split
/// in two.
const ASR_URL: &str = "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8/resolve/84b478d541cdbf0c296a7ab5f1e20a6f8f998114";
/// Silero VAD (MIT, LICENSES/MIT-silero-vad.txt), from sherpa-onnx's `asr-models` release. Carried
/// because no address for it names a commit, so it could be replaced as the archive was.
const VAD_BYTES: &[u8] = include_bytes!("../../models/silero_vad.onnx");
pub const ASR_DIR: &str = "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8";
const VAD_FILE: &str = "silero_vad.onnx";
const MARKER: &str = ".verified-v1";
const STAGING_PREFIX: &str = ".incomplete-";
const ATTEMPTS: u32 = 3;
const RETRY_WAIT: Duration = Duration::from_secs(if cfg!(test) { 0 } else { 2 });

const CANT_OPEN: &str = "Yoke couldn't open its speech model. Quit and reopen Yoke, then try again. If it still fails, write to us from Help.";
const CANT_SAVE: &str = "Yoke couldn't save its speech model on this Mac. Quit and reopen Yoke, then try again. If it still fails, write to us from Help.";

/// The published file of July 2025.
pub const VAD: Pinned = Pinned {
    name: VAD_FILE,
    size: 643_854,
    sha256: "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6",
};
/// The files as published on 2026-11-06.
pub const ASR_FILES: [Pinned; 4] = [
    Pinned {
        name: "encoder.int8.onnx",
        size: 652_282_309,
        sha256: "92a10bd9c23936ea0566c29f963bc57c2a5df4261b6a8921c39abea66557ca8b",
    },
    Pinned {
        name: "decoder.int8.onnx",
        size: 7_257_753,
        sha256: "4d097bae3bac5c96018d5293ba39f1b657296102b142affda40378f38b020f41",
    },
    Pinned {
        name: "joiner.int8.onnx",
        size: 1_739_080,
        sha256: "77a29f3e5ac7d37074e0af465391b80f314015d5b97f0f90c6c7767f1d56f428",
    },
    Pinned {
        name: "tokens.txt",
        size: 9_384,
        sha256: "ec182b70dd42113aff6c5372c75cac58c952443eb22322f57bbd7f53977d497d",
    },
];

#[derive(Debug, Clone)]
pub struct ModelPaths {
    pub encoder: PathBuf,
    pub decoder: PathBuf,
    pub joiner: PathBuf,
    pub tokens: PathBuf,
    pub vad: PathBuf,
}

impl ModelPaths {
    fn expected(&self) -> [(&PathBuf, Pinned); 5] {
        [
            (&self.encoder, ASR_FILES[0]),
            (&self.decoder, ASR_FILES[1]),
            (&self.joiner, ASR_FILES[2]),
            (&self.tokens, ASR_FILES[3]),
            (&self.vad, VAD),
        ]
    }
}

pub fn model_paths(root: &Path) -> ModelPaths {
    let d = root.join(ASR_DIR);
    ModelPaths {
        encoder: d.join(ASR_FILES[0].name),
        decoder: d.join(ASR_FILES[1].name),
        joiner: d.join(ASR_FILES[2].name),
        tokens: d.join(ASR_FILES[3].name),
        vad: root.join(VAD_FILE),
    }
}

/// Where Yoke keeps the models: `<app support>/voice-models`.
pub fn default_root() -> PathBuf {
    crate::store::Store::default_dir().join("voice-models")
}

/// The cheap guard run before every load: every file exists at its pinned size.
pub fn verify_sizes(p: &ModelPaths) -> Result<(), String> {
    for (f, pin) in p.expected() {
        check_size(f, pin.size)?;
    }
    Ok(())
}

/// Ready = downloaded, checksummed once (marker present) and still the right sizes.
pub fn is_ready(root: &Path) -> bool {
    root.join(MARKER).is_file() && verify_sizes(&model_paths(root)).is_ok()
}

/// Progress of a first-run download: bytes so far and the total.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Progress {
    pub done: u64,
    pub total: u64,
}

/// What a person reads about a failed download: what to do, with no sizes or addresses. The detail
/// goes to the log.
fn plain(e: &DownloadError) -> &'static str {
    match e {
        DownloadError::Offline(_) => {
            "Yoke couldn't download its speech model. Check your internet connection, then try again."
        }
        DownloadError::Refused(_) => {
            "Yoke's speech model can't be downloaded right now. Try again in a few minutes. If it still fails, write to us from Help."
        }
        DownloadError::Changed(_) => {
            "This version of Yoke can't download its speech model. Update Yoke, then try again. If it still fails, write to us from Help."
        }
        DownloadError::Disk(e) if e.kind() == std::io::ErrorKind::StorageFull => {
            "This Mac is too full for Yoke's speech model. Free up 1 GB, then try again."
        }
        DownloadError::Disk(_) => CANT_SAVE,
    }
}

/// Logs why the model couldn't be put in place, and gives what a person reads.
pub(crate) fn cant_save(e: std::io::Error) -> String {
    let e = DownloadError::Disk(e);
    eprintln!("yoke voice: speech model: {e}");
    plain(&e).into()
}

/// Logs why a model on this Mac won't load, and gives what a person reads.
pub(crate) fn cant_open(why: String) -> String {
    eprintln!("yoke voice: the speech model won't load: {why}");
    CANT_OPEN.into()
}

/// Make sure the models are present and verified under `root`, downloading what is missing. An
/// error is worded for the person. Callers serialize on one lock across ensure and load (see engine).
pub fn ensure(root: &Path, progress: &dyn Fn(Progress)) -> Result<ModelPaths, String> {
    let paths = model_paths(root);
    if is_ready(root) {
        return Ok(paths);
    }
    std::fs::create_dir_all(root).map_err(cant_save)?;
    clean_stale_staging(root);
    let staging = Staging::new(root).map_err(cant_save)?;

    if check_pinned(&paths.vad, VAD).is_err() {
        let staged = staging.path.join(VAD_FILE);
        std::fs::write(&staged, VAD_BYTES).map_err(cant_save)?;
        std::fs::rename(&staged, &paths.vad).map_err(cant_save)?;
    }

    let asr_dir = root.join(ASR_DIR);
    let asr_ok = ASR_FILES
        .iter()
        .all(|pin| check_pinned(&asr_dir.join(pin.name), *pin).is_ok());
    if !asr_ok {
        let staged_dir = staging.path.join(ASR_DIR);
        std::fs::create_dir_all(&staged_dir).map_err(cant_save)?;
        fetch(ASR_URL, &ASR_FILES, &staged_dir, progress)?;
        if asr_dir.exists() {
            std::fs::remove_dir_all(&asr_dir).map_err(cant_save)?;
        }
        std::fs::rename(&staged_dir, &asr_dir).map_err(cant_save)?;
    }

    std::fs::write(root.join(MARKER), b"sha256 verified\n").map_err(cant_save)?;
    Ok(paths)
}

/// Downloads `pins` from `base` into `dir`, each checked as it arrives. Progress counts them as one.
pub(crate) fn fetch(
    base: &str,
    pins: &[Pinned],
    dir: &Path,
    progress: &dyn Fn(Progress),
) -> Result<(), String> {
    let total = pins.iter().map(|p| p.size).sum();
    let mut before = 0;
    for pin in pins {
        let url = format!("{base}/{}", pin.name);
        with_retry(pin.name, || {
            download(&url, &dir.join(pin.name), *pin, &|done| {
                progress(Progress {
                    done: before + done,
                    total,
                })
            })
        })?;
        before += pin.size;
    }
    Ok(())
}

/// A staging folder inside `root` (same volume, so the final rename is atomic), removed on drop.
struct Staging {
    path: PathBuf,
}

impl Staging {
    fn new(root: &Path) -> std::io::Result<Self> {
        let path = root.join(format!("{STAGING_PREFIX}{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path)?;
        Ok(Self { path })
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn clean_stale_staging(root: &Path) {
    let Ok(rd) = std::fs::read_dir(root) else {
        return;
    };
    for e in rd.flatten() {
        if e.file_name().to_string_lossy().starts_with(STAGING_PREFIX) {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

/// Tries a download a few times. A file that isn't the pinned one or a disk that won't take it is
/// the same the next time, so neither is tried again.
fn with_retry(
    what: &str,
    mut attempt: impl FnMut() -> Result<(), DownloadError>,
) -> Result<(), String> {
    let mut i = 1;
    loop {
        let Err(e) = attempt() else { return Ok(()) };
        eprintln!("yoke voice: {what} download attempt {i}/{ATTEMPTS} failed: {e}");
        let lasting = matches!(e, DownloadError::Changed(_) | DownloadError::Disk(_));
        if lasting || i == ATTEMPTS {
            return Err(plain(&e).into());
        }
        std::thread::sleep(RETRY_WAIT * i);
        i += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pinned::pin_for;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn not_ready_without_the_marker_even_if_sizes_match() {
        let dir = tempfile::tempdir().unwrap();
        let m = model_paths(dir.path());
        for (f, pin) in m.expected() {
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::File::create(f).unwrap().set_len(pin.size).unwrap();
        }
        assert!(verify_sizes(&m).is_ok());
        assert!(!is_ready(dir.path()));
        std::fs::write(dir.path().join(MARKER), b"").unwrap();
        assert!(is_ready(dir.path()));
        // A file truncated after verification is caught by the size check.
        std::fs::File::options()
            .write(true)
            .open(&m.joiner)
            .unwrap()
            .set_len(10)
            .unwrap();
        assert!(!is_ready(dir.path()));
        assert!(verify_sizes(&m).unwrap_err().contains("joiner.int8.onnx"));
    }

    /// Serves each request the next answer, `(status, body)`, and counts them.
    fn serve(answers: Vec<(u16, &'static [u8])>) -> (String, std::sync::Arc<AtomicUsize>) {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let base = format!("http://{}", server.server_addr());
        let asked = std::sync::Arc::new(AtomicUsize::new(0));
        let count = asked.clone();
        std::thread::spawn(move || {
            for (status, body) in answers {
                let Ok(req) = server.recv() else { return };
                count.fetch_add(1, Ordering::SeqCst);
                let _ = req.respond(tiny_http::Response::from_data(body).with_status_code(status));
            }
        });
        (base, asked)
    }

    fn fetch_one(answers: Vec<(u16, &'static [u8])>) -> (Result<(), String>, usize) {
        let dir = tempfile::tempdir().unwrap();
        let (base, asked) = serve(answers);
        let got = fetch(&base, &[pin_for("a.onnx", b"right")], dir.path(), &|_| {});
        (got, asked.load(Ordering::SeqCst))
    }

    #[test]
    fn a_replaced_file_is_refused_at_once_with_words_to_act_on() {
        for body in [&b"another size"[..], b"wrong"] {
            let (got, asked) = fetch_one(vec![(200, body), (200, body), (200, body)]);
            let said = got.unwrap_err();
            assert!(said.contains("Update Yoke, then try again"), "{said}");
            assert!(!said.contains("bytes") && !said.contains(".onnx"), "{said}");
            assert!(!said.chars().any(|c| c.is_ascii_digit()), "{said}");
            assert_eq!(asked, 1, "the same wrong file would come again");
        }
    }

    #[test]
    fn a_server_error_is_tried_again() {
        let (got, asked) = fetch_one(vec![(503, b""), (200, b"right")]);
        assert_eq!((got, asked), (Ok(()), 2));
        let (got, asked) = fetch_one(vec![(503, b""), (503, b""), (503, b"")]);
        assert!(got.unwrap_err().contains("Try again in a few minutes"));
        assert_eq!(asked, 3);
    }

    #[test]
    fn a_full_disk_and_a_lost_connection_say_what_to_do() {
        let full = DownloadError::Disk(std::io::ErrorKind::StorageFull.into());
        assert!(plain(&full).contains("Free up 1 GB"));
        let dir = tempfile::tempdir().unwrap();
        // Nothing listens on a port that was just let go.
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .and_then(|l| l.local_addr())
            .unwrap()
            .port();
        let base = format!("http://127.0.0.1:{port}");
        let got = fetch(&base, &[VAD], dir.path(), &|_| {});
        assert!(got.unwrap_err().contains("Check your internet connection"));
    }

    #[test]
    fn progress_counts_the_files_as_one_download() {
        let dir = tempfile::tempdir().unwrap();
        let (base, _) = serve(vec![(200, b"first"), (200, b"second")]);
        let pins = [pin_for("a", b"first"), pin_for("b", b"second")];
        let seen = std::cell::RefCell::new(vec![]);
        fetch(&base, &pins, dir.path(), &|p| {
            seen.borrow_mut().push((p.done, p.total))
        })
        .unwrap();
        assert_eq!(*seen.borrow(), [(5, 11), (11, 11)]);
        assert_eq!(std::fs::read(dir.path().join("b")).unwrap(), b"second");
    }

    /// A release file can be replaced under the same address, as this model's archive was.
    #[test]
    fn the_speech_model_comes_from_an_address_that_names_a_commit() {
        for url in [ASR_URL, crate::voice::speaker::MODEL_URL] {
            let commit = url.rsplit("/resolve/").next().unwrap();
            assert!(
                commit.len() == 40 && commit.chars().all(|c| c.is_ascii_hexdigit()),
                "{url}"
            );
        }
    }

    #[test]
    fn the_speech_detector_yoke_carries_is_the_pinned_one() {
        assert_eq!(pin_for(VAD_FILE, VAD_BYTES).sha256, VAD.sha256);
        assert_eq!(VAD_BYTES.len() as u64, VAD.size);
    }

    /// The real first-run download (about 660 MB).
    #[test]
    #[ignore = "downloads about 660 MB; run with --ignored"]
    fn downloads_and_verifies_the_published_models() {
        let dir = tempfile::tempdir().unwrap();
        let last = std::cell::Cell::new(None);
        let m = ensure(dir.path(), &|p| last.set(Some(p))).expect("download");
        assert!(is_ready(dir.path()));
        assert!(verify_sizes(&m).is_ok());
        assert_eq!(last.get().map(|p| p.done == p.total), Some(true));
    }
}
