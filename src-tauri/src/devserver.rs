//! A dev build's window loads its pages from the dev server (`devUrl`). Started
//! without it (the binary run by hand instead of through `npx tauri dev`), the window
//! opens anyway, titled "Yoke" and blank white, on top of whatever Yoke is already
//! running. A dev build checks for the server first and stops if it isn't there.
//! Every checkout's dev server takes the same port, so it also stops when the server
//! there serves another checkout, whose pages would run over this one's backend.

use std::net::{TcpStream, ToSocketAddrs};
use std::path::Path;
use std::time::Duration;
use tauri::Url;

/// The checkout this build was compiled from: src-tauri's parent.
pub const CHECKOUT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/..");

/// Where vite.config.ts's dev server says which checkout it serves.
const CHECKOUT_PATH: &str = "/__yoke/checkout";

/// Why a dev build can't show its own pages, or `None` when this checkout's dev server at `url` answers.
pub fn missing(url: &Url, timeout: Duration, here: &Path) -> Option<String> {
    let host = url.host_str().unwrap_or("localhost");
    let port = url.port_or_known_default().unwrap_or(80);
    // `localhost` names both 127.0.0.1 and ::1; the server may listen on either one.
    let answers = (host, port)
        .to_socket_addrs()
        .map(|mut addrs| addrs.any(|a| TcpStream::connect_timeout(&a, timeout).is_ok()))
        .unwrap_or(false);
    if answers {
        let served = ureq::AgentBuilder::new()
            .timeout(timeout)
            .build()
            .get(&format!(
                "{}{CHECKOUT_PATH}",
                url.as_str().trim_end_matches('/')
            ))
            .call()
            .ok()
            .and_then(|r| r.into_string().ok());
        let here = here.canonicalize().ok();
        return match served {
            Some(p) if here.is_some() && std::fs::canonicalize(&p).ok() == here => None,
            Some(p) if Path::new(&p).is_dir() => Some(format!(
                "Yoke (dev build): the page server at {host}:{port} serves another checkout, {p}, so this window \
                 would show its pages over this checkout's backend. Stop that server, then start this one with `npx tauri dev`."
            )),
            _ => Some(format!(
                "Yoke (dev build): the page server at {host}:{port} doesn't say which checkout it serves, so it may \
                 be another one's. Stop it, then start this checkout's with `npx tauri dev`."
            )),
        };
    }
    Some(format!(
        "Yoke (dev build): nothing is serving the window's pages at {host}:{port}, so it would open blank. \
         Start it with `npx tauri dev`, which runs the dev server first."
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    const WAIT: Duration = Duration::from_millis(500);

    fn url(port: u16) -> Url {
        Url::parse(&format!("http://localhost:{port}")).unwrap()
    }

    #[test]
    fn a_dev_server_that_isnt_running_stops_the_launch_with_how_to_start_it() {
        let port = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let why = missing(&url(port), WAIT, Path::new("/x"))
            .expect("no server on the port, so no window");
        assert!(why.contains(&format!("localhost:{port}")), "{why}");
        assert!(why.contains("npx tauri dev"), "{why}");
    }

    /// A page server that answers every request once with `status` and `body`.
    fn serve(status: &str, body: String) -> u16 {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = server.local_addr().unwrap().port();
        let status = status.to_string();
        std::thread::spawn(move || {
            for mut conn in server.incoming().flatten() {
                let mut buf = [0u8; 4096];
                let _ = std::io::Read::read(&mut conn, &mut buf);
                let reply = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = std::io::Write::write_all(&mut conn, reply.as_bytes());
            }
        });
        port
    }

    fn checkout() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    #[test]
    fn this_checkouts_dev_server_lets_the_window_open() {
        let here = checkout();
        let port = serve("200 OK", here.path().display().to_string());
        assert_eq!(missing(&url(port), WAIT, here.path()), None);
    }

    #[test]
    fn another_checkouts_dev_server_stops_the_launch_and_names_it() {
        let (here, there) = (checkout(), checkout());
        let port = serve("200 OK", there.path().display().to_string());
        let why = missing(&url(port), WAIT, here.path()).expect("another checkout's pages");
        assert!(why.contains(&there.path().display().to_string()), "{why}");
        assert!(why.contains(&format!("localhost:{port}")), "{why}");
    }

    #[test]
    fn a_page_server_that_cant_say_its_checkout_stops_the_launch() {
        let here = checkout();
        let port = serve("404 Not Found", String::new());
        let why = missing(&url(port), WAIT, here.path()).expect("an older or foreign page server");
        assert!(why.contains("doesn't say which checkout"), "{why}");
    }
}
