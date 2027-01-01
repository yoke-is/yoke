//! A Mac's location on a project's invited-agent list. The hardware id stays local.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hmac::{Hmac, Mac as _};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

/// A local fingerprint of the joined project reference, never chosen by a room snapshot.
pub fn project(relay: &str, room: &str) -> String {
    use sha2::Digest;
    let mut hash = Sha256::new();
    hash.update(b"yoke-agent-project/1\0");
    for part in [relay.trim_end_matches('/').as_bytes(), room.as_bytes()] {
        hash.update((part.len() as u64).to_be_bytes());
        hash.update(part);
    }
    URL_SAFE_NO_PAD.encode(hash.finalize())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Mac {
    pub id: String,
    pub name: String,
}

impl Mac {
    /// The device id is the key, not a field or a prefix of the result. Changing a room's
    /// encryption key doesn't change the location; another project gets a different id.
    pub fn for_project(device: &str, project: &str, name: &str) -> Self {
        let mut hash = Hmac::<Sha256>::new_from_slice(device.as_bytes())
            .expect("HMAC accepts a key of any length");
        hash.update(b"yoke-agent-mac/1\0");
        hash.update(project.as_bytes());
        let words: Vec<_> = name.split_whitespace().collect();
        let name = crate::secrets::redact(&words.join(" "));
        let name: String = name.chars().filter(|c| !c.is_control()).take(100).collect();
        Self {
            id: URL_SAFE_NO_PAD.encode(hash.finalize().into_bytes()),
            name: if name.trim().is_empty() {
                "Mac".into()
            } else {
                name
            },
        }
    }

    pub fn valid_id(id: &str) -> bool {
        URL_SAFE_NO_PAD.decode(id).is_ok_and(|v| v.len() == 32)
    }

    pub fn valid(&self) -> bool {
        Self::valid_id(&self.id)
            && !self.name.trim().is_empty()
            && self.name.chars().count() <= 100
            && !self.name.chars().any(char::is_control)
    }
}

/// Local-only identity. No Serialize or Debug: only `in_project` produces a shared value.
pub struct Local {
    device: String,
    name: String,
}

impl Local {
    /// Read before taking the joined room's lock; a failed hardware read leaves it unknown.
    pub fn current() -> Option<Self> {
        Some(Self {
            device: crate::yoked::pairing::hardware_uuid().ok()?,
            name: crate::yoked::pairing::mac_name(),
        })
    }

    pub fn in_project(&self, project: &str) -> Mac {
        Mac::for_project(&self.device, project, &self.name)
    }

    #[cfg(test)]
    pub fn given(device: &str, name: &str) -> Self {
        Self {
            device: device.into(),
            name: name.into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_mac_project_reference_includes_the_relay() {
        let scope = project("https://relay.test", "0123456789abcdef0123456789abcdef");
        assert_eq!(scope, "oGLsUH8Gmbb1nNkaBQqwHmwWMW3B92bwMxsINQLfunI");
        assert_eq!(
            scope,
            project("https://relay.test/", "0123456789abcdef0123456789abcdef")
        );
        assert_ne!(
            scope,
            project("https://other.test", "0123456789abcdef0123456789abcdef")
        );
        assert_ne!(
            project("https://relay.test", "a"),
            project("https://relay.test", "b")
        );
    }

    #[test]
    fn same_members_macs_are_stable_distinct_and_project_scoped() {
        let first = Mac::for_project("zqxv-device-one", "project-a", "Studio");
        assert_eq!(
            first,
            Mac::for_project("zqxv-device-one", "project-a", "Studio")
        );
        assert_ne!(
            first.id,
            Mac::for_project("zqxv-device-two", "project-a", "Studio").id
        );
        assert_ne!(
            first.id,
            Mac::for_project("zqxv-device-one", "project-b", "Studio").id
        );
        assert_eq!(
            first.id,
            Mac::for_project("zqxv-device-one", "project-a", "Renamed").id
        );
        assert_eq!(first.id, "t_VY2owgnESlgPqwSBdTL2XvZAJqYITw3_IpFznZfYk");
        assert_eq!(first.name, "Studio");
        assert!(first.valid());
        assert!(!serde_json::to_string(&first)
            .unwrap()
            .contains("zqxv-device"));
    }
}
