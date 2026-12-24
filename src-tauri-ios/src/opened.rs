//! A message link the phone was opened with: `https://yoke.is/m/<project>/<message>`, which iOS
//! hands to the app instead of the browser. It names a message by two ids and nothing else, so
//! opening one shows a chat this phone already holds, asks its own Mac for the message when it is
//! older than that, or says it isn't there.

use serde::Serialize;
use std::sync::Mutex;
use tauri::Url;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MessageLink {
    pub project: String,
    pub message: String,
}

/// The newest link the page hasn't taken yet: one that launched the app comes before its page.
#[derive(Default)]
pub struct Opened(pub Mutex<Option<MessageLink>>);

/// A Yoke ULID: 26 Crockford base-32 characters, the first at most 7.
fn ulid(id: &str) -> bool {
    id.len() == 26
        && id.bytes().enumerate().all(|(i, b)| {
            matches!(b, b'0'..=b'9' | b'A'..=b'H' | b'J' | b'K' | b'M' | b'N' | b'P'..=b'T' | b'V'..=b'Z')
                && (i > 0 || b <= b'7')
        })
}

/// The message `url` names, or `None` for any other address.
pub fn message_link(url: &Url) -> Option<MessageLink> {
    if url.scheme() != "https"
        || url.host_str() != Some("yoke.is")
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let ids = url.path().strip_prefix("/m/")?;
    let (project, message) = ids.strip_suffix('/').unwrap_or(ids).split_once('/')?;
    (ulid(project) && ulid(message)).then(|| MessageLink {
        project: project.into(),
        message: message.into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const PROJECT: &str = "01M9SK7RAMXYTNN0VZ47N2FD5W";
    const MESSAGE: &str = "01MAJNVQCMBZ9X1Y1VVWKPGANS";

    fn read(url: &str) -> Option<MessageLink> {
        message_link(&Url::parse(url).unwrap())
    }

    #[test]
    fn a_message_link_names_its_project_and_message() {
        let link = Some(MessageLink {
            project: PROJECT.into(),
            message: MESSAGE.into(),
        });
        let url = format!("https://yoke.is/m/{PROJECT}/{MESSAGE}");
        assert_eq!(read(&url), link);
        // What a mail or chat app adds to a link it passes on changes nothing.
        assert_eq!(read(&format!("{url}/?utm_source=x#top")), link);
    }

    #[test]
    fn any_other_address_opens_nothing() {
        for url in [
            format!("http://yoke.is/m/{PROJECT}/{MESSAGE}"),
            format!("https://yoke.is.example.com/m/{PROJECT}/{MESSAGE}"),
            format!("https://yoke.is@example.com/m/{PROJECT}/{MESSAGE}"),
            format!("https://yoke.is:8443/m/{PROJECT}/{MESSAGE}"),
            format!("https://yoke.is/s/{PROJECT}/{MESSAGE}"),
            format!("https://yoke.is/m/{PROJECT}"),
            format!("https://yoke.is/m/{PROJECT}/{MESSAGE}/more"),
            format!("https://yoke.is/m/{PROJECT}/msg-{MESSAGE}"),
            format!("https://yoke.is/m/{}/{MESSAGE}", PROJECT.to_lowercase()),
            "https://yoke.is/signed-in/iphone?code=c&state=s".into(),
        ] {
            assert_eq!(read(&url), None, "{url}");
        }
    }
}
