use serde::Serialize;
use tauri::Url;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ItemKind {
    Message,
    Task,
    Epic,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Link {
    pub room: String,
    pub kind: ItemKind,
    /// Empty when the link names its item by `share` instead.
    pub id: String,
    /// The shared link a task or epic was sealed from under an alias, which its host looks up.
    pub share: Option<String>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Destination {
    pub project: String,
    pub kind: ItemKind,
    pub id: String,
}

fn id_part(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn valid_id(kind: ItemKind, id: &str) -> bool {
    if id.len() > 128 {
        return false;
    }
    match kind {
        ItemKind::Message => match id.split_once('#') {
            Some((event, reply)) => {
                id_part(event) && !reply.is_empty() && reply.bytes().all(|b| b.is_ascii_digit())
            }
            None => id_part(id),
        },
        ItemKind::Task | ItemKind::Epic => id.split('.').all(id_part),
    }
}

/// A link Yoke was opened with: a shared item, still to be found among this Mac's projects, or a
/// message by its project's id.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Opened {
    Item(Link),
    Message(Destination),
}

impl Opened {
    pub(crate) fn parse(url: &Url) -> Option<Self> {
        Link::parse(url)
            .map(Self::Item)
            .or_else(|| message_link(url).map(Self::Message))
    }
}

/// A Yoke ULID: 26 Crockford base-32 characters, the first at most 7.
fn ulid(id: &str) -> bool {
    id.len() == 26
        && id.bytes().enumerate().all(|(i, b)| {
            matches!(b, b'0'..=b'9' | b'A'..=b'H' | b'J' | b'K' | b'M' | b'N' | b'P'..=b'T' | b'V'..=b'Z')
                && (i > 0 || b <= b'7')
        })
}

/// The web link to a message (`https://yoke.is/m/<project>/<message>`), whose page opens it in
/// Yoke: the two ids and nothing else. `None` unless both are ids the page takes.
pub(crate) fn message_url(project: &str, id: &str) -> Option<String> {
    (ulid(project) && ulid(id)).then(|| format!("{}/m/{project}/{id}", crate::relay::base()))
}

/// `yoke://message?project=<id>&id=<id>`, as a message link's page opens it: the ids of a project
/// and of a message in it, and nothing else.
fn message_link(url: &Url) -> Option<Destination> {
    if url.scheme() != "yoke"
        || url.host_str() != Some("message")
        || !url.path().is_empty()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let (mut project, mut id) = (None, None);
    for (field, value) in url.query_pairs() {
        match field.as_ref() {
            "project" if project.is_none() => project = Some(value.into_owned()),
            "id" if id.is_none() => id = Some(value.into_owned()),
            _ => return None,
        }
    }
    let (project, id) = (project?, id?);
    (ulid(&project) && ulid(&id)).then_some(Destination {
        project,
        kind: ItemKind::Message,
        id,
    })
}

impl Link {
    /// An item address carries identifiers only. The project must already be available in Yoke.
    pub(crate) fn parse(url: &Url) -> Option<Self> {
        if url.scheme() != "yoke"
            || url.host_str() != Some("shared-item")
            || !url.path().is_empty()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.port().is_some()
            || url.fragment().is_some()
        {
            return None;
        }
        let (mut room, mut kind, mut id, mut share) = (None, None, None, None);
        for (field, value) in url.query_pairs() {
            match field.as_ref() {
                "room" if room.is_none() => room = Some(value.into_owned()),
                "kind" if kind.is_none() => {
                    kind = Some(match value.as_ref() {
                        "message" => ItemKind::Message,
                        "task" => ItemKind::Task,
                        "epic" => ItemKind::Epic,
                        _ => return None,
                    });
                }
                "id" if id.is_none() => id = Some(value.into_owned()),
                "share" if share.is_none() => share = Some(value.into_owned()),
                _ => return None,
            }
        }
        let (room, kind) = (room?, kind?);
        if room.len() != 32 || !room.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return None;
        }
        match (id, share) {
            (Some(id), None) => valid_id(kind, &id).then_some(Self {
                room,
                kind,
                id,
                share: None,
            }),
            (None, Some(share)) => {
                (kind != ItemKind::Message && (1..=64).contains(&share.len()) && id_part(&share))
                    .then_some(Self {
                        room,
                        kind,
                        id: String::new(),
                        share: Some(share),
                    })
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOM: &str = "0123456789abcdef0123456789abcdef";

    fn parse(url: &str) -> Option<Link> {
        Link::parse(&Url::parse(url).ok()?)
    }

    #[test]
    fn shared_item_link_reads_a_message_reply_task_or_epic() {
        for (kind, input, expected, expected_kind) in [
            ("message", "msg-1", "msg-1", ItemKind::Message),
            ("message", "msg_A-1%230", "msg_A-1#0", ItemKind::Message),
            ("task", "yoke-2.1", "yoke-2.1", ItemKind::Task),
            ("epic", "yoke-3", "yoke-3", ItemKind::Epic),
        ] {
            assert_eq!(
                parse(&format!(
                    "yoke://shared-item?room={ROOM}&kind={kind}&id={input}"
                )),
                Some(Link {
                    room: ROOM.into(),
                    kind: expected_kind,
                    id: expected.into(),
                    share: None,
                })
            );
        }
        let destination = Destination {
            project: "local-project".into(),
            kind: ItemKind::Epic,
            id: "yoke-3".into(),
        };
        assert_eq!(
            serde_json::to_value(destination).unwrap(),
            serde_json::json!({"project": "local-project", "kind": "epic", "id": "yoke-3"})
        );
    }

    #[test]
    fn a_hidden_task_or_epic_is_named_by_its_link_alone() {
        assert_eq!(
            parse(&format!(
                "yoke://shared-item?room={ROOM}&kind=task&share=AbC_1-2"
            )),
            Some(Link {
                room: ROOM.into(),
                kind: ItemKind::Task,
                id: String::new(),
                share: Some("AbC_1-2".into()),
            })
        );
        for query in [
            "kind=message&share=s1",
            "kind=task&share=s1&id=yoke-1",
            "kind=task&share=",
            "kind=task&share=a.b",
            "kind=task&share=s1&share=s2",
        ] {
            assert_eq!(
                parse(&format!("yoke://shared-item?room={ROOM}&{query}")),
                None,
                "{query}"
            );
        }
        let long = "s".repeat(65);
        assert_eq!(
            parse(&format!(
                "yoke://shared-item?room={ROOM}&kind=epic&share={long}"
            )),
            None
        );
    }

    #[test]
    fn shared_item_link_rejects_other_routes_secrets_and_malformed_ids() {
        let query = format!("room={ROOM}&kind=message&id=m1");
        for url in [
            format!("https://shared-item?{query}"),
            format!("yoke://join?{query}"),
            format!("yoke://shared-item/extra?{query}"),
            format!("yoke://shared-item/?{query}"),
            format!("yoke://user:secret@shared-item?{query}"),
            format!("yoke://shared-item:80?{query}"),
            format!("yoke://shared-item?{query}#k=secret"),
            format!("yoke://shared-item?{query}&key=secret"),
            format!("yoke://shared-item?{query}&id=m2"),
            format!("yoke://shared-item?{query}&room={ROOM}"),
            format!("yoke://shared-item?{query}&kind=task"),
            format!("yoke://shared-item?room={ROOM}&kind=message"),
            format!("yoke://shared-item?room={ROOM}&kind=canvas&id=m1"),
            "yoke://shared-item?room=short&kind=message&id=m1".into(),
            format!(
                "yoke://shared-item?room={}&kind=message&id=m1",
                ROOM.to_uppercase()
            ),
            format!("yoke://shared-item?room={ROOM}&kind=message&id=m1%23"),
            format!("yoke://shared-item?room={ROOM}&kind=message&id=m1%23abc"),
            format!("yoke://shared-item?room={ROOM}&kind=message&id=m1%230%231"),
            format!("yoke://shared-item?room={ROOM}&kind=task&id=../project"),
            format!("yoke://shared-item?room={ROOM}&kind=task&id=task..02"),
            format!(
                "yoke://shared-item?room={ROOM}&kind=epic&id={}",
                "x".repeat(129)
            ),
        ] {
            assert!(parse(&url).is_none(), "{url}");
        }
    }

    const PROJECT: &str = "01M9HVYV5NYG2WAZ2W2D2HCSFV";
    const MESSAGE: &str = "01MAB89KXCXZPW1PS1HE3E6YJK";

    fn opened(url: &str) -> Option<Opened> {
        Opened::parse(&Url::parse(url).ok()?)
    }

    #[test]
    fn a_message_link_opens_the_message_in_the_project_it_names() {
        assert_eq!(
            opened(&format!("yoke://message?project={PROJECT}&id={MESSAGE}")),
            Some(Opened::Message(Destination {
                project: PROJECT.into(),
                kind: ItemKind::Message,
                id: MESSAGE.into(),
            }))
        );
        assert!(matches!(
            opened(&format!(
                "yoke://shared-item?room={ROOM}&kind=task&id=yoke-2"
            )),
            Some(Opened::Item(_))
        ));
    }

    #[test]
    fn a_message_link_with_anything_but_two_ids_opens_nothing() {
        let query = format!("project={PROJECT}&id={MESSAGE}");
        for url in [
            format!("https://message?{query}"),
            format!("yoke://shared-item?{query}"),
            format!("yoke://message/extra?{query}"),
            format!("yoke://message/?{query}"),
            format!("yoke://user:secret@message?{query}"),
            format!("yoke://message:80?{query}"),
            format!("yoke://message?{query}#k=secret"),
            format!("yoke://message?{query}&key=secret"),
            format!("yoke://message?{query}&token=x"),
            format!("yoke://message?{query}&id={MESSAGE}"),
            format!("yoke://message?{query}&project={PROJECT}"),
            format!("yoke://message?project={PROJECT}"),
            format!("yoke://message?id={MESSAGE}"),
            format!(
                "yoke://message?project={}&id={MESSAGE}",
                PROJECT.to_lowercase()
            ),
            format!("yoke://message?project={PROJECT}&id=msg-{MESSAGE}"),
            format!("yoke://message?project={PROJECT}&id={MESSAGE}0"),
            format!("yoke://message?project={PROJECT}&id=8{}", &MESSAGE[1..]),
            format!("yoke://message?project={PROJECT}&id={}U", &MESSAGE[..25]),
            format!("yoke://message?project=../{}&id={MESSAGE}", &PROJECT[3..]),
        ] {
            assert!(opened(&url).is_none(), "{url}");
        }
    }

    #[test]
    fn a_message_url_is_the_two_ids_and_nothing_else() {
        const PROJECT: &str = "01M9SK7RAMXYTNN0VZ47N2FD5W";
        const MESSAGE: &str = "01MAJNVQCMBZ9X1Y1VVWKPGANS";
        let url = message_url(PROJECT, MESSAGE).unwrap();
        assert_eq!(
            url,
            "https://yoke.is/m/01M9SK7RAMXYTNN0VZ47N2FD5W/01MAJNVQCMBZ9X1Y1VVWKPGANS"
        );
        // Room keys and invite secrets travel in a link's fragment or query: this has neither.
        let url = Url::parse(&url).unwrap();
        assert_eq!((url.query(), url.fragment()), (None, None));
        for (project, id) in [
            (PROJECT, "not-picked-up-01MAJNVQCMBZ9X1Y1VVWKPGANS"),
            (PROJECT, "01MAJNVQCMBZ9X1Y1VVWKPGANS#k=secret"),
            (PROJECT, ""),
            ("yoke", MESSAGE),
        ] {
            assert_eq!(message_url(project, id), None, "{project} {id}");
        }
    }
}
