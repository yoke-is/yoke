//! Files pinned by size and SHA-256: a size-capped streaming download that checks both, and the
//! same checks for a file already on disk. Always built, so any feature can fetch a pinned file.

use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::Path;
use std::time::Duration;

/// A published file's name, exact size and SHA-256 (lowercase hex).
#[derive(Debug, Clone, Copy)]
pub struct Pinned {
    pub name: &'static str,
    pub size: u64,
    pub sha256: &'static str,
}

/// Whether `f` exists at exactly `want` bytes.
pub fn check_size(f: &Path, want: u64) -> Result<(), String> {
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

/// Stream `url` to `dest`, hashing as it goes, and accept it only if size and digest match.
/// `server` names the source in errors ("the model server").
pub fn download(
    url: &str,
    dest: &Path,
    pin: Pinned,
    server: &str,
    progress: &dyn Fn(u64, u64),
) -> Result<(), String> {
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(20))
        .timeout_read(Duration::from_secs(60))
        .build();
    let resp = agent.get(url).call().map_err(|e| match e {
        ureq::Error::Status(code, _) => format!("{server} returned HTTP {code}"),
        ureq::Error::Transport(t) => {
            format!("couldn't reach {server}; check your internet connection ({t})")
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
}
