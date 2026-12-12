//! A dev build's window loads its pages from the dev server (`devUrl`). Started
//! without it (the binary run by hand instead of through `npx tauri dev`), the window
//! opens anyway, titled "Yoke" and blank white, on top of whatever Yoke is already
//! running. A dev build checks for the server first and stops if it isn't there.

use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;
use tauri::Url;

/// Why a dev build can't show its pages, or `None` when the dev server at `url` answers.
pub fn missing(url: &Url, timeout: Duration) -> Option<String> {
    let host = url.host_str().unwrap_or("localhost");
    let port = url.port_or_known_default().unwrap_or(80);
    // `localhost` names both 127.0.0.1 and ::1; the server may listen on either one.
    let answers = (host, port)
        .to_socket_addrs()
        .map(|mut addrs| addrs.any(|a| TcpStream::connect_timeout(&a, timeout).is_ok()))
        .unwrap_or(false);
    if answers {
        return None;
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
        let why = missing(&url(port), WAIT).expect("no server on the port, so no window");
        assert!(why.contains(&format!("localhost:{port}")), "{why}");
        assert!(why.contains("npx tauri dev"), "{why}");
    }

    #[test]
    fn a_running_dev_server_lets_the_window_open() {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = server.local_addr().unwrap().port();
        assert_eq!(missing(&url(port), WAIT), None);
    }
}
