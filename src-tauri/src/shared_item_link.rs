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

#[derive(Serialize)]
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
}
