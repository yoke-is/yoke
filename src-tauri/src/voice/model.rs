//! The on-device speech models: Silero VAD and Parakeet-TDT 0.6b v2 (int8), from sherpa-onnx's
//! published release files. Downloaded once into app support and checked against pinned sizes and
//! SHA-256 digests.
//!
//! Two levels of checking:
//! - after a download, every file's SHA-256 is checked, then a marker file records that;
//! - before every load, sizes are checked (cheap). A truncated .onnx makes ONNX Runtime throw a
//!   C++ exception across the FFI boundary, which aborts the process, so nothing reaches the
//!   runtime without passing this.

use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

const RELEASE: &str = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models";
pub const ASR_DIR: &str = "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8";
const VAD_FILE: &str = "silero_vad.onnx";
const MARKER: &str = ".verified-v1";
const STAGING_PREFIX: &str = ".incomplete-";
const ATTEMPTS: u32 = 3;

#[derive(Debug, Clone, Copy)]
pub struct Pinned {
    pub name: &'static str,
    pub size: u64,
    pub sha256: &'static str,
}

/// The release files as published on 2026-11-06 (checked 2026-12-10).
pub const VAD: Pinned = Pinned {
    name: VAD_FILE,
    size: 643_854,
    sha256: "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6",
};
pub const ASR_TARBALL: Pinned = Pinned {
    name: "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2",
    size: 482_440_461,
    sha256: "6fc4426b54aa549a0019b8a75b8dea59164e71790a37ac56a045ad57f915f714",
};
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

fn check_size(f: &Path, want: u64) -> Result<(), String> {
    match std::fs::metadata(f) {
        Ok(md) if md.len() == want => Ok(()),
        Ok(md) => Err(format!(
            "{} is {} bytes, expected {want} (truncated or corrupt)",
            f.display(),
            md.len()
        )),
        Err(e) => Err(format!("{}: {e}", f.display())),
    }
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

pub fn sha256_file(f: &Path) -> Result<String, String> {
    let mut file = std::fs::File::open(f).map_err(|e| format!("{}: {e}", f.display()))?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("{}: {e}", f.display()))?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex(&h.finalize()))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Full check of one file against its pin: size first (cheap), then digest.
pub fn check_pinned(f: &Path, pin: Pinned) -> Result<(), String> {
    check_size(f, pin.size)?;
    let got = sha256_file(f)?;
    if got != pin.sha256 {
        return Err(format!(
            "{} has SHA-256 {got}, expected {} (corrupt download)",
            f.display(),
            pin.sha256
        ));
    }
    Ok(())
}

/// Progress of a first-run download: bytes so far and the total, per stage.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Progress {
    pub stage: Stage,
    pub done: u64,
    pub total: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stage {
    Download,
    Unpack,
    Verify,
}

impl Stage {
    pub fn as_str(self) -> &'static str {
        match self {
            Stage::Download => "download",
            Stage::Unpack => "unpack",
            Stage::Verify => "verify",
        }
    }
}

/// Make sure the models are present and verified under `root`, downloading what is missing from
/// the sherpa-onnx release. Callers serialize on one lock across ensure and load (see engine).
pub fn ensure(root: &Path, progress: &dyn Fn(Progress)) -> Result<ModelPaths, String> {
    ensure_from(root, RELEASE, progress)
}

pub(crate) fn ensure_from(
    root: &Path,
    base: &str,
    progress: &dyn Fn(Progress),
) -> Result<ModelPaths, String> {
    let paths = model_paths(root);
    if is_ready(root) {
        return Ok(paths);
    }
    std::fs::create_dir_all(root).map_err(|e| e.to_string())?;
    clean_stale_staging(root);
    let staging = Staging::new(root)?;

    if check_pinned(&paths.vad, VAD).is_err() {
        let tmp = staging.path.join(VAD_FILE);
        with_retry("silero_vad.onnx download", || {
            download(&format!("{base}/{VAD_FILE}"), &tmp, VAD, &|_, _| {})
        })?;
        std::fs::rename(&tmp, &paths.vad).map_err(|e| e.to_string())?;
    }

    let asr_dir = root.join(ASR_DIR);
    let asr_ok = ASR_FILES
        .iter()
        .all(|pin| check_pinned(&asr_dir.join(pin.name), *pin).is_ok());
    if !asr_ok {
        let tarball = staging.path.join(ASR_TARBALL.name);
        let url = format!("{base}/{}", ASR_TARBALL.name);
        with_retry("speech model download", || {
            download(&url, &tarball, ASR_TARBALL, &|done, total| {
                progress(Progress {
                    stage: Stage::Download,
                    done,
                    total,
                })
            })
        })?;
        let unpacked = staging.path.join("unpacked");
        unpack(&tarball, &unpacked, &|done| {
            progress(Progress {
                stage: Stage::Unpack,
                done,
                total: ASR_TARBALL.size,
            })
        })?;
        let _ = std::fs::remove_file(&tarball);
        let staged_dir = unpacked.join(ASR_DIR);
        let total: u64 = ASR_FILES.iter().map(|p| p.size).sum();
        let mut done = 0;
        for pin in ASR_FILES {
            check_pinned(&staged_dir.join(pin.name), pin)?;
            done += pin.size;
            progress(Progress {
                stage: Stage::Verify,
                done,
                total,
            });
        }
        if asr_dir.exists() {
            std::fs::remove_dir_all(&asr_dir).map_err(|e| e.to_string())?;
        }
        std::fs::rename(&staged_dir, &asr_dir)
            .map_err(|e| format!("failed to install the speech model: {e}"))?;
    }

    verify_sizes(&paths)?;
    std::fs::write(root.join(MARKER), b"sha256 verified\n").map_err(|e| e.to_string())?;
    Ok(paths)
}

/// A staging folder inside `root` (same volume, so the final rename is atomic), removed on drop.
struct Staging {
    path: PathBuf,
}

impl Staging {
    fn new(root: &Path) -> Result<Self, String> {
        let path = root.join(format!("{STAGING_PREFIX}{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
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

pub(crate) fn with_retry(
    what: &str,
    mut attempt: impl FnMut() -> Result<(), String>,
) -> Result<(), String> {
    let mut last = String::new();
    for i in 1..=ATTEMPTS {
        match attempt() {
            Ok(()) => return Ok(()),
            Err(e) => {
                eprintln!("yoke voice: {what} attempt {i}/{ATTEMPTS} failed: {e}");
                last = e;
                if i < ATTEMPTS {
                    std::thread::sleep(Duration::from_secs(2 * i as u64));
                }
            }
        }
    }
    Err(format!("{what} failed after {ATTEMPTS} attempts: {last}"))
}

/// Stream `url` to `dest`, hashing as it goes, and accept it only if size and digest match.
pub(crate) fn download(
    url: &str,
    dest: &Path,
    pin: Pinned,
    progress: &dyn Fn(u64, u64),
) -> Result<(), String> {
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(20))
        .timeout_read(Duration::from_secs(60))
        .build();
    let resp = agent.get(url).call().map_err(|e| match e {
        ureq::Error::Status(code, _) => format!("the model server returned HTTP {code}"),
        ureq::Error::Transport(t) => {
            format!("couldn't reach the model server; check your internet connection ({t})")
        }
    })?;
    let mut body = resp.into_reader();
    let mut out = std::fs::File::create(dest).map_err(|e| format!("{}: {e}", dest.display()))?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 16];
    let mut done = 0u64;
    loop {
        let n = body
            .read(&mut buf)
            .map_err(|e| format!("download interrupted: {e}"))?;
        if n == 0 {
            break;
        }
        done += n as u64;
        if done > pin.size {
            return Err(format!(
                "{} is larger than the expected {} bytes",
                pin.name, pin.size
            ));
        }
        h.update(&buf[..n]);
        out.write_all(&buf[..n])
            .map_err(|e| format!("{}: {e}", dest.display()))?;
        progress(done, pin.size);
    }
    out.flush().map_err(|e| e.to_string())?;
    if done != pin.size {
        return Err(format!(
            "{} is {done} bytes, expected {}",
            pin.name, pin.size
        ));
    }
    let got = hex(&h.finalize());
    if got != pin.sha256 {
        return Err(format!(
            "{} has SHA-256 {got}, expected {}",
            pin.name, pin.sha256
        ));
    }
    Ok(())
}

/// Unpack a .tar.bz2, refusing any entry that would land outside `dest`.
fn unpack(tarball: &Path, dest: &Path, progress: &dyn Fn(u64)) -> Result<(), String> {
    struct Counting<'a, R> {
        inner: R,
        done: u64,
        last: u64,
        progress: &'a dyn Fn(u64),
    }
    impl<R: Read> Read for Counting<'_, R> {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let n = self.inner.read(buf)?;
            self.done += n as u64;
            if self.done - self.last >= 4 << 20 {
                self.last = self.done;
                (self.progress)(self.done);
            }
            Ok(n)
        }
    }
    std::fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    let f = std::fs::File::open(tarball).map_err(|e| e.to_string())?;
    let size = f.metadata().map_err(|e| e.to_string())?.len();
    let counting = Counting {
        inner: std::io::BufReader::new(f),
        done: 0,
        last: 0,
        progress,
    };
    let mut archive = tar::Archive::new(bzip2::read::BzDecoder::new(counting));
    for entry in archive
        .entries()
        .map_err(|e| format!("unpack failed: {e}"))?
    {
        let mut entry = entry.map_err(|e| format!("unpack failed: {e}"))?;
        // `unpack_in` refuses paths with `..` or absolute roots.
        if !entry
            .unpack_in(dest)
            .map_err(|e| format!("unpack failed: {e}"))?
        {
            return Err("unpack failed: the archive has a path outside its folder".into());
        }
    }
    // The tar reader stops at the end-of-archive marker, before the last compressed bytes.
    progress(size);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pin_for(name: &'static str, data: &[u8]) -> Pinned {
        let mut h = Sha256::new();
        h.update(data);
        let digest: &'static str = Box::leak(hex(&h.finalize()).into_boxed_str());
        Pinned {
            name,
            size: data.len() as u64,
            sha256: digest,
        }
    }

    #[test]
    fn check_pinned_rejects_wrong_size_and_wrong_digest() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("x.bin");
        std::fs::write(&f, b"hello").unwrap();
        let good = pin_for("x.bin", b"hello");
        assert!(check_pinned(&f, good).is_ok());
        let short = Pinned { size: 4, ..good };
        assert!(check_pinned(&f, short).unwrap_err().contains("expected 4"));
        let other = pin_for("x.bin", b"world");
        assert!(check_pinned(&f, other).unwrap_err().contains("SHA-256"));
    }

    #[test]
    fn sha256_matches_a_known_vector() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("abc");
        std::fs::write(&f, b"abc").unwrap();
        assert_eq!(
            sha256_file(&f).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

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

    #[test]
    fn unpack_refuses_paths_that_escape_the_folder() {
        let dir = tempfile::tempdir().unwrap();
        let tarball = dir.path().join("evil.tar.bz2");
        {
            let f = std::fs::File::create(&tarball).unwrap();
            let enc = bzip2::write::BzEncoder::new(f, bzip2::Compression::fast());
            let mut b = tar::Builder::new(enc);
            let mut header = tar::Header::new_gnu();
            let data = b"x";
            header.set_size(data.len() as u64);
            header.set_mode(0o644);
            // Write the raw name so the builder's own `..` check doesn't stop the test.
            let name = b"../escaped.txt";
            header.as_old_mut().name[..name.len()].copy_from_slice(name);
            header.set_cksum();
            b.append(&header, &data[..]).unwrap();
            b.into_inner().unwrap().finish().unwrap();
        }
        let dest = dir.path().join("out");
        assert!(unpack(&tarball, &dest, &|_| {}).is_err());
        assert!(!dir.path().join("escaped.txt").exists());
    }

    /// The real first-run download against the published release (about 480 MB).
    #[test]
    #[ignore = "downloads ~480 MB from GitHub; run with --ignored"]
    fn downloads_and_verifies_the_published_models() {
        let dir = tempfile::tempdir().unwrap();
        let last = std::cell::Cell::new(None);
        let m = ensure(dir.path(), &|p| last.set(Some(p))).expect("download");
        assert!(is_ready(dir.path()));
        assert!(verify_sizes(&m).is_ok());
        assert_eq!(last.get().map(|p| p.stage), Some(Stage::Verify));
    }
}
