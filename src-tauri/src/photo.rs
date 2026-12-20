//! People's photos for the window to show. Clerk keeps them, and the window itself loads no
//! remote pictures, so this reads each one and hands it over as a `data:` address.
use base64::Engine;
use std::io::Read;
use std::time::Duration;

/// Twice the widest circle the window draws a photo in, for a sharp one on a Retina screen.
const SIDE: u32 = 192;
const MAX_BYTES: u64 = 1024 * 1024;

/// `photo`, an address the relay gave for someone, as a `data:` address the window can show;
/// `None` when it can't be read. Nothing but the request goes to Clerk: no sign-in, no name.
pub fn load(photo: &str) -> Option<String> {
    fetch(&address(photo)?)
}

/// Where a small square of `photo` is, or `None` for an address anywhere but Clerk's image host.
pub(crate) fn address(photo: &str) -> Option<String> {
    let mut url = tauri::Url::parse(photo).ok()?;
    let clerks = url.scheme() == "https"
        && url.host_str() == Some("img.clerk.com")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none();
    if !clerks {
        return None;
    }
    url.set_query(Some(&format!("width={SIDE}&height={SIDE}&fit=crop")));
    url.set_fragment(None);
    Some(url.into())
}

/// The picture at `url`, by its own bytes whatever the answer calls it.
fn fetch(url: &str) -> Option<String> {
    let answer = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(15))
        .redirects(0)
        .build()
        .get(url)
        .call()
        .ok()?;
    if answer.status() != 200 {
        return None;
    }
    let mut bytes = Vec::new();
    let mut body = answer.into_reader().take(MAX_BYTES + 1);
    body.read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_BYTES {
        return None;
    }
    let kind = match bytes.as_slice() {
        [0xff, 0xd8, 0xff, ..] => "jpeg",
        [0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n', ..] => "png",
        [b'G', b'I', b'F', b'8', ..] => "gif",
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "webp",
        _ => return None,
    };
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Some(format!("data:image/{kind};base64,{b64}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;

    /// A one-request image host answering `head` and `body`.
    fn serve(head: &str, body: &[u8]) -> String {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/ada", l.local_addr().unwrap());
        let mut answer = format!(
            "HTTP/1.1 {head}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .into_bytes();
        answer.extend_from_slice(body);
        std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let _ = s.read(&mut [0; 4096]);
            let _ = s.write_all(&answer);
        });
        url
    }

    #[test]
    fn only_clerks_image_host_is_ever_asked() {
        assert_eq!(
            address("https://img.clerk.com/ada").as_deref(),
            Some("https://img.clerk.com/ada?width=192&height=192&fit=crop")
        );
        assert_eq!(
            address("https://img.clerk.com/ada?width=9000#x").as_deref(),
            Some("https://img.clerk.com/ada?width=192&height=192&fit=crop")
        );
        for other in [
            "http://img.clerk.com/ada",
            "https://img.clerk.com.evil.example/ada",
            "https://img.clerk.com@evil.example/ada",
            "https://u:p@img.clerk.com/ada",
            "https://img.clerk.com:8443/ada",
            "https://evil.example/https://img.clerk.com/ada",
            "file:///etc/passwd",
            "data:image/png;base64,AAAA",
            "",
        ] {
            assert_eq!(address(other), None, "{other}");
            assert_eq!(load(other), None, "{other}");
        }
    }

    #[test]
    fn a_picture_is_named_by_its_own_bytes() {
        for (bytes, kind) in [
            (&b"\xff\xd8\xff\xe0rest"[..], "image/jpeg"),
            (b"\x89PNG\r\n\x1a\nrest", "image/png"),
            (b"GIF89arest", "image/gif"),
            (b"RIFF\x04\0\0\0WEBPrest", "image/webp"),
        ] {
            let url = serve("200 OK\r\nContent-Type: text/html", bytes);
            let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
            assert_eq!(fetch(&url), Some(format!("data:{kind};base64,{b64}")));
        }
    }

    #[test]
    fn anything_but_a_small_picture_is_no_photo() {
        let mut big = b"\xff\xd8\xff\xe0".to_vec();
        big.resize(1024 * 1024 + 1, 0);
        for (head, body) in [
            ("200 OK\r\nContent-Type: image/jpeg", &b"<html>"[..]),
            ("200 OK\r\nContent-Type: image/svg+xml", b"<svg onload='x'>"),
            ("200 OK", b""),
            ("200 OK", &big),
            ("404 Not Found", b"\xff\xd8\xff\xe0rest"),
            (
                "302 Found\r\nLocation: http://127.0.0.1:9/",
                b"\xff\xd8\xff\xe0rest",
            ),
        ] {
            assert_eq!(fetch(&serve(head, body)), None, "{head}");
        }
        assert_eq!(fetch("http://127.0.0.1:9/nobody"), None);
    }
}
