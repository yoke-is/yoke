//! Raster attachments for an iMessage copy, taken from the same standalone
//! data-URI Markdown that the chat renderer accepts. Files live only for a send.
use crate::bridge::{BridgeError, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

pub(crate) struct Media {
    dir: PathBuf,
    pub files: Vec<PathBuf>,
    pub text: String,
}
impl Drop for Media {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}
impl Media {
    pub fn from_markdown(root: &Path, text: &str) -> Result<Self> {
        let text = &*crate::chat::marked_images(text);
        let dir = root.join("presence-media").join(crate::store::new_id());
        fs::create_dir_all(dir.parent().unwrap())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&dir)?;
        }
        #[cfg(not(unix))]
        fs::create_dir(&dir)?;
        let mut out = Self {
            dir,
            files: Vec::new(),
            text: crate::chat::text_with_image_notice(text, "[Image data omitted from text]"),
        };
        static IMAGE: OnceLock<regex::Regex> = OnceLock::new();
        let image = IMAGE.get_or_init(|| regex::Regex::new(r"^!\[[^\]\r\n]*\]\(data:image/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})\)$").unwrap());
        let mut fence: Option<(char, usize)> = None;
        for line in text.lines().map(str::trim) {
            let first = line.chars().next().unwrap_or(' ');
            let run = line.chars().take_while(|c| *c == first).count();
            if matches!(first, '`' | '~') && run >= 3 {
                match fence {
                    None => fence = Some((first, run)),
                    Some((c, n)) if c == first && run >= n && line[run..].trim().is_empty() => {
                        fence = None
                    }
                    _ => {}
                }
                continue;
            }
            if fence.is_some() {
                continue;
            }
            let Some(caps) = image.captures(line) else {
                continue;
            };
            if "data:image/".len() + caps[1].len() + ";base64,".len() + caps[2].len()
                > 6 * 1024 * 1024
            {
                return Err(BridgeError::Invalid(
                    "Screenshot is too large. Resize it and post a new update.".into(),
                ));
            }
            let bytes = STANDARD.decode(&caps[2]).map_err(|_| {
                BridgeError::Invalid("Screenshot data could not be decoded.".into())
            })?;
            let valid = match &caps[1] {
                "png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
                "jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
                "gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
                "webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
                _ => false,
            };
            if !valid {
                return Err(BridgeError::Invalid(
                    "Screenshot data is not a supported raster image.".into(),
                ));
            }
            let file = out.dir.join(format!("{}.{}", out.files.len(), &caps[1]));
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            options.open(&file)?.write_all(&bytes)?;
            out.files.push(file);
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_picture_saved_as_bare_data_is_attached_like_a_marked_one() {
        let d = tempfile::tempdir().unwrap();
        let png = b"\x89PNG\r\n\x1a\nrest";
        let data = format!("data:image/png;base64,{}", STANDARD.encode(png));
        let text = format!("Look:\n{data}\n```\n{data}\n```");
        let media = Media::from_markdown(d.path(), &text).unwrap();
        assert_eq!(media.files.len(), 1);
        assert_eq!(fs::read(&media.files[0]).unwrap(), png);
        assert!(media
            .text
            .starts_with("Look:\n[Image data omitted from text]\n```"));
    }
}
