//! The signed-in person's own hosted pages, which Yoke's server lists for them (`GET /api/deploys`),
//! and a one-use address that opens one signed in (`POST /api/preview-grants/<name>`), as the Mac's
//! `site_deploy.rs` makes. Failures are told in fixed words: nothing the server sent is shown, and
//! no error carries a token.

use serde::{Deserialize, Serialize};
use std::io::Read;
use std::time::Duration;
use tauri::Url;

const NOT_OPENED: &str = "Yoke couldn't open that page. Try again.";
const NOT_LISTED: &str = "Yoke couldn't check your pages. Try again.";

/// A page that is up.
#[derive(Debug, PartialEq, Serialize)]
pub struct Page {
    /// The project's id on the Mac, with a named product's own part after a dot.
    pub id: String,
    /// What the server knows it by, for [`address`].
    pub name: String,
}

#[derive(Deserialize)]
struct Listed {
    previews: Vec<Preview>,
}

#[derive(Deserialize)]
struct Preview {
    id: String,
    url: Option<String>,
    state: String,
}

#[derive(Deserialize)]
struct Grant {
    token: String,
    url: String,
}

/// The pages that `jwt`'s person has up, in the server's order.
pub fn list(base: &str, jwt: &str) -> Result<Vec<Page>, String> {
    let listed: Listed = asked(request("GET", base, "/api/deploys", jwt).call(), |_| {
        NOT_LISTED
    })?;
    Ok((listed.previews.into_iter())
        .filter(|p| p.state == "live")
        .filter_map(|p| {
            let url = Url::parse(&p.url?).ok()?;
            let name = named(&url)?.into();
            Some(Page { id: p.id, name })
        })
        .collect())
}

/// An address that opens the page `name` signed in as `jwt`'s person. It works once, for five minutes.
pub fn address(base: &str, jwt: &str, name: &str) -> Result<String, String> {
    if !is_name(name) {
        return Err(NOT_OPENED.into());
    }
    let path = format!("/api/preview-grants/{name}");
    let grant: Grant = asked(
        request("POST", base, &path, jwt).call(),
        |status| match status {
            402 => "This page is paused. Resume it from Yoke on your Mac.",
            403 | 404 => "This page isn't up any more.",
            _ => NOT_OPENED,
        },
    )?;
    let token = grant.token.split_once('.');
    let hex = |s: &str| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit());
    let mut url = Url::parse(&grant.url).map_err(|_| NOT_OPENED)?;
    if !token.is_some_and(|(a, b)| hex(a) && hex(b)) || named(&url) != Some(name) {
        return Err(NOT_OPENED.into());
    }
    url.set_path("/__yoke/access");
    url.set_fragment(None);
    url.set_query(Some(&format!("grant={}", grant.token)));
    Ok(url.into())
}

fn is_name(name: &str) -> bool {
    (name.strip_prefix("ydp-")).is_some_and(|id| {
        id.len() == 20 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

/// The name in a page's address: `https://<from its id>--ydp-….` or `https://ydp-….`.
fn named(url: &Url) -> Option<&str> {
    if url.scheme() != "https" {
        return None;
    }
    let first = url.host_str()?.split('.').next()?;
    let rest = first.split_once("--").map_or(first, |(_, rest)| rest);
    // Yoke's test server puts words of its own after the name.
    let name = rest.get(..24).filter(|n| is_name(n))?;
    (rest.len() == 24 || rest[24..].starts_with('-')).then_some(name)
}

fn request(method: &str, base: &str, path: &str, jwt: &str) -> ureq::Request {
    ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(20))
        // The token may not follow a redirect to another server.
        .redirects(0)
        .build()
        .request(method, &format!("{base}{path}"))
        .set("Authorization", &format!("Bearer {jwt}"))
}

fn asked<T: serde::de::DeserializeOwned>(
    answer: Result<ureq::Response, ureq::Error>,
    refused: impl Fn(u16) -> &'static str,
) -> Result<T, String> {
    match answer {
        Ok(r) if r.status() == 200 => {
            serde_json::from_reader(r.into_reader().take(256 * 1024)).map_err(|_| refused(200).into())
        }
        Ok(r) => Err(refused(r.status()).into()),
        Err(ureq::Error::Status(status, _)) => Err(match status {
            401 => "Yoke didn't accept your sign-in. In Settings, sign out, log in again, then try again.",
            429 => "Too many tries. Wait a minute, then try again.",
            _ => refused(status),
        }
        .into()),
        Err(ureq::Error::Transport(_)) => {
            Err("Yoke couldn't be reached. Check your connection and try again.".into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::push::tests::fake;

    const NAME: &str = "ydp-0123456789abcdef0123";

    #[test]
    fn only_pages_that_are_up_are_listed_by_what_their_address_says() {
        let (base, server) = fake(1, |_, _| {
            let page = |id: &str, url: &str, state: &str| serde_json::json!({"id": id, "url": url, "state": state, "paid_until": null, "price_credits": 5});
            let previews = [
                page(
                    "p-1.shop",
                    &format!("https://p-1-shop--{NAME}.pages.example/"),
                    "live",
                ),
                page("p-2", &format!("https://{NAME}.team.workers.dev"), "live"),
                page(
                    "p-3",
                    &format!("https://a--{NAME}-staging.pages.example"),
                    "live",
                ),
                page("p-4", &format!("https://b--{NAME}.pages.example"), "paused"),
                page("p-5", &format!("http://c--{NAME}.pages.example"), "live"),
                page("p-6", &format!("https://d--{NAME}0.pages.example"), "live"),
                page("p-7", "https://elsewhere.example", "live"),
                serde_json::json!({"id": "p-8", "url": null, "state": "live"}),
            ];
            (200, serde_json::json!({ "previews": previews }).to_string())
        });
        let page = |id: &str| Page {
            id: id.into(),
            name: NAME.into(),
        };
        assert_eq!(
            list(&base, "at-1").unwrap(),
            [page("p-1.shop"), page("p-2"), page("p-3")]
        );
        let asked = server.join().unwrap();
        assert_eq!(asked[0].0, "GET /api/deploys HTTP/1.1");
        assert_eq!(asked[0].1, "Bearer at-1");
    }

    #[test]
    fn a_page_opens_with_a_pass_for_that_page_alone() {
        let token = format!("{}.{}", "a".repeat(64), "b".repeat(64));
        let url = format!("https://shop--{NAME}.pages.example/x?y#z");
        let other = "https://shop--ydp-ffffffffffffffffffff.pages.example/".to_string();
        let good = format!("https://shop--{NAME}.pages.example/__yoke/access?grant={token}");
        for (token, url, opens) in [
            (token.clone(), url.clone(), Some(good)),
            (token.clone(), other, None),
            (token.clone(), url.replace("https", "http"), None),
            (token.replace('a', "&"), url.clone(), None),
            ("a".repeat(129), url, None),
        ] {
            let body = serde_json::json!({"token": token, "url": url, "expires_in": 300});
            let (base, server) = fake(1, move |_, _| (200, body.to_string()));
            assert_eq!(address(&base, "at-1", NAME).ok(), opens);
            let asked = server.join().unwrap();
            assert_eq!(
                asked[0].0,
                format!("POST /api/preview-grants/{NAME} HTTP/1.1")
            );
            assert_eq!(asked[0].1, "Bearer at-1");
        }
        // Nothing listens here: a request would fail as unreachable, not with these words.
        for bad in [
            "",
            "ydp-",
            "ydp-0123456789abcdef012/",
            "ydp-0123456789ABCDEF0123",
        ] {
            assert_eq!(
                address("http://127.0.0.1:9", "at-1", bad).unwrap_err(),
                "Yoke couldn't open that page. Try again."
            );
        }
    }

    #[test]
    fn a_list_that_cant_be_read_says_so_and_never_that_there_are_none() {
        for (status, body) in [(404, "zqxv"), (502, "zqxv"), (200, "zqxv"), (200, "{}")] {
            let (base, server) = fake(1, move |_, _| (status, body.into()));
            assert_eq!(
                list(&base, "at-1").unwrap_err(),
                "Yoke couldn't check your pages. Try again."
            );
            server.join().unwrap();
        }
    }

    #[test]
    fn a_refusal_is_told_in_fixed_words() {
        for (status, said) in [
            (401, "Yoke didn't accept your sign-in. In Settings, sign out, log in again, then try again."),
            (402, "This page is paused. Resume it from Yoke on your Mac."),
            (404, "This page isn't up any more."),
            (429, "Too many tries. Wait a minute, then try again."),
            (503, "Yoke couldn't open that page. Try again."),
        ] {
            let (base, server) = fake(1, move |_, _| (status, r#"{"error":"zqxv"}"#.into()));
            assert_eq!(address(&base, "at-1", NAME).unwrap_err(), said);
            server.join().unwrap();
        }
    }
}
