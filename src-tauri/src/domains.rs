//! The email domains a project on the project server is open to. Anyone Clerk says holds a
//! verified mailbox at one joins at its role with no Admit; removing it takes out the people it
//! let in. The relay keeps the domains (`relay/src/room.ts`); this Mac only asks it, with the
//! host's sign-in, and logs each change that went through in `room-links.jsonl` with its undo.

use crate::project_tasks::{Refusal, Server};
use crate::room::RoomRole;
use serde::{Deserialize, Serialize};
use std::path::Path;

/// Why adding a domain waits: it lets new people in.
pub const STOPPED: &str = "Everything is stopped. Resume to share the project with a domain.";
/// Why a project can't be shared by domain from this Mac.
pub const NOT_ON_SERVER: &str =
    "Only a project on the project server can be shared with everyone at a domain.";

/// The server's operator hasn't turned domains on. Share says the same (`domainShareLogic.ts`).
pub const NOT_SET_UP: &str =
    "Sharing with a domain isn't set up on this server. Invite people by email instead.";

pub const ADD_UNDO: &str = "remove the domain";
pub const REMOVE_UNDO: &str = "add it again; people it removed come back only if you admit them";

/// One domain the project is open to, as the relay lists it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Domain {
    pub domain: String,
    pub role: RoomRole,
    /// When it was added (ms).
    #[serde(default)]
    pub created: u64,
    /// How many people in the project joined through it.
    #[serde(default)]
    pub joined: u64,
}

/// The project's domains, oldest first.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Domains {
    pub domains: Vec<Domain>,
    /// The server counts no sign-in for domains, so no one can join through one.
    #[serde(default)]
    pub not_set_up: bool,
}

/// What removing a domain did: how many people it took out with it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Removed {
    pub domain: String,
    pub removed: usize,
}

/// What a person reads when the server refuses, by the relay's code. Never the raw answer.
fn said(r: Refusal, domain: &str) -> String {
    match r.code.as_deref() {
        Some("bad_domain") => format!("{domain} isn't a domain. Type one like example.com."),
        Some("free_domain") => {
            "Free email domains like gmail.com can't be added. Invite people by email instead."
                .into()
        }
        Some("bad_role") => "Pick Admin, Team lead, Collaborator or Viewer for the domain.".into(),
        Some("domain_exists") => format!(
            "{domain} is already shared at another role. Remove it, then add it again to change its role."
        ),
        Some("too_many_domains") => {
            "This project is shared with 10 domains already. Remove one to add another.".into()
        }
        Some("domains_not_set_up") => NOT_SET_UP.into(),
        Some("no_domain") => format!("This project isn't shared with {domain}."),
        Some("tasks_not_here") => NOT_ON_SERVER.into(),
        Some("host_only") => "Only the project's owner can share it with a domain.".into(),
        Some("not_found") => {
            "The project server can't share with a domain yet. Try again after it is updated."
                .into()
        }
        Some(_) => "The project server couldn't change the project's domains.".into(),
        // Not asked at all (no sign-in, or no answer), or its answer couldn't be read. Those words
        // are already plain.
        None => r.why,
    }
}

/// A domain as one URL path segment: what the relay stores holds only these.
fn segment(domain: &str) -> Option<&str> {
    let ok = !domain.is_empty()
        && domain.len() <= 253
        && domain
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-');
    ok.then_some(domain)
}

/// The project's domains, oldest first, each with how many people joined through it.
pub fn list(server: &dyn Server) -> Result<Domains, String> {
    let v = server
        .ask("GET", "/domains", None)
        .map_err(|r| said(r, "the domain"))?;
    serde_json::from_value(v)
        .map_err(|_| "The project server's list of domains couldn't be read.".into())
}

/// Open project `project` to everyone with a verified mailbox at `domain`, at `role`. Refused
/// while everything is stopped (`may_send`). Logged only once the server confirms, with the
/// domain as the server stored it.
pub fn add(
    dir: &Path,
    project: &str,
    server: &dyn Server,
    domain: &str,
    role: RoomRole,
    may_send: &dyn Fn() -> bool,
) -> Result<Domain, String> {
    if !may_send() {
        return Err(STOPPED.into());
    }
    let typed = domain.trim();
    if typed.is_empty() {
        return Err("Type a domain, like example.com.".into());
    }
    let body = serde_json::json!({ "domain": typed, "role": role });
    let v = server
        .ask("POST", "/domains", Some(body))
        .map_err(|r| said(r, typed))?;
    let added: Domain = serde_json::from_value(v)
        .map_err(|_| "The project server's answer couldn't be read.".to_string())?;
    crate::rooms::log_domain(
        dir,
        project,
        "domain_add",
        &added.domain,
        Some(added.role),
        ADD_UNDO,
    );
    Ok(added)
}

/// Close `domain`: no one new joins through it, and the people it let in are taken out. It only
/// ends access, so it goes while everything is stopped too. Logged once the server confirms.
pub fn remove(
    dir: &Path,
    project: &str,
    server: &dyn Server,
    domain: &str,
) -> Result<Removed, String> {
    let Some(path) = segment(domain) else {
        return Err(format!("This project isn't shared with {domain}."));
    };
    // Its role, for the log line, as listed just before; the removal goes ahead without it.
    let role = list(server)
        .ok()
        .and_then(|l| l.domains.into_iter().find(|d| d.domain == domain))
        .map(|d| d.role);
    let v = server
        .ask("DELETE", &format!("/domains/{path}"), None)
        .map_err(|r| said(r, domain))?;
    let removed = v["removed"].as_array().map_or(0, Vec::len);
    let domain = v["domain"].as_str().unwrap_or(domain).to_string();
    crate::rooms::log_domain(dir, project, "domain_remove", &domain, role, REMOVE_UNDO);
    Ok(Removed { domain, removed })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::cell::RefCell;

    /// The relay's domain routes, as `relay/src/room.ts` answers them.
    #[derive(Default)]
    struct FakeServer {
        asked: RefCell<Vec<(String, String, Option<Value>)>>,
        refuse: Option<&'static str>,
    }

    impl Server for FakeServer {
        fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
            self.asked
                .borrow_mut()
                .push((method.into(), path.into(), body.clone()));
            if method == "GET" {
                let mut listed = json!({"domains": [{"domain": "ibm.com", "role": "viewer", "created": 5, "joined": 4}]});
                if self.refuse == Some("domains_not_set_up") {
                    listed["not_set_up"] = json!(true);
                }
                return Ok(listed);
            }
            if let Some(code) = self.refuse {
                return Err(Refusal {
                    code: Some(code.into()),
                    why: format!("The project server refused (400 {code})."),
                });
            }
            Ok(match method {
                "POST" => json!({"domain": "ibm.com", "role": body.unwrap()["role"], "created": 9}),
                _ => {
                    json!({"domain": "ibm.com", "removed": ["user_a", "user_b", "user_c", "user_d"]})
                }
            })
        }
    }

    fn log(dir: &Path) -> Vec<Value> {
        std::fs::read_to_string(dir.join(crate::rooms::LINK_LOG))
            .unwrap_or_default()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    #[test]
    fn adding_a_domain_sends_it_with_its_role_and_logs_it_with_its_undo() {
        let d = tempfile::tempdir().unwrap();
        let server = FakeServer::default();
        let added = add(
            d.path(),
            "P",
            &server,
            " IBM.com ",
            RoomRole::Viewer,
            &|| true,
        )
        .unwrap();
        assert_eq!(added.domain, "ibm.com");
        let asked = server.asked.borrow();
        assert_eq!(asked[0].0, "POST");
        assert_eq!(asked[0].1, "/domains");
        assert_eq!(
            asked[0].2,
            Some(json!({"domain": "IBM.com", "role": "viewer"}))
        );
        let lines = log(d.path());
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0]["action"], "domain_add");
        assert_eq!(lines[0]["domain"], "ibm.com");
        assert_eq!(lines[0]["role"], "viewer");
        assert_eq!(lines[0]["undo"], "remove the domain");
        assert_eq!(lines[0]["project"], "P");
    }

    #[test]
    fn a_domain_the_server_refuses_is_said_in_words_and_logs_nothing() {
        let d = tempfile::tempdir().unwrap();
        let server = FakeServer {
            refuse: Some("free_domain"),
            ..Default::default()
        };
        let e = add(
            d.path(),
            "P",
            &server,
            "gmail.com",
            RoomRole::Collaborator,
            &|| true,
        )
        .unwrap_err();
        assert_eq!(
            e,
            "Free email domains like gmail.com can't be added. Invite people by email instead."
        );
        assert!(log(d.path()).is_empty());
        let server = FakeServer {
            refuse: Some("too_many_domains"),
            ..Default::default()
        };
        let e = add(d.path(), "P", &server, "ibm.com", RoomRole::Viewer, &|| {
            true
        })
        .unwrap_err();
        assert_eq!(
            e,
            "This project is shared with 10 domains already. Remove one to add another."
        );
        let server = FakeServer {
            refuse: Some("bad_role"),
            ..Default::default()
        };
        let e = add(d.path(), "P", &server, "ibm.com", RoomRole::Lead, &|| true).unwrap_err();
        assert_eq!(
            e,
            "Pick Admin, Team lead, Collaborator or Viewer for the domain."
        );
        assert!(log(d.path()).is_empty());
    }

    #[test]
    fn adding_a_domain_is_refused_while_everything_is_stopped() {
        let d = tempfile::tempdir().unwrap();
        let server = FakeServer::default();
        let e = add(d.path(), "P", &server, "ibm.com", RoomRole::Viewer, &|| {
            false
        })
        .unwrap_err();
        assert_eq!(
            e,
            "Everything is stopped. Resume to share the project with a domain."
        );
        assert!(server.asked.borrow().is_empty());
        assert!(log(d.path()).is_empty());
    }

    #[test]
    fn removing_a_domain_says_how_many_went_and_logs_it_with_its_role_and_undo() {
        let d = tempfile::tempdir().unwrap();
        let server = FakeServer::default();
        let removed = remove(d.path(), "P", &server, "ibm.com").unwrap();
        assert_eq!(
            removed,
            Removed {
                domain: "ibm.com".into(),
                removed: 4
            }
        );
        let asked = server.asked.borrow();
        assert_eq!(
            (asked[1].0.as_str(), asked[1].1.as_str()),
            ("DELETE", "/domains/ibm.com")
        );
        let lines = log(d.path());
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0]["action"], "domain_remove");
        assert_eq!(lines[0]["domain"], "ibm.com");
        assert_eq!(lines[0]["role"], "viewer");
        assert_eq!(
            lines[0]["undo"],
            "add it again; people it removed come back only if you admit them"
        );
    }

    #[test]
    fn a_removal_the_server_refuses_logs_nothing_and_a_strange_domain_is_never_sent() {
        let d = tempfile::tempdir().unwrap();
        let server = FakeServer {
            refuse: Some("no_domain"),
            ..Default::default()
        };
        let e = remove(d.path(), "P", &server, "ibm.com").unwrap_err();
        assert_eq!(e, "This project isn't shared with ibm.com.");
        assert!(log(d.path()).is_empty());
        let server = FakeServer::default();
        assert!(remove(d.path(), "P", &server, "../members/user_a").is_err());
        assert!(server.asked.borrow().is_empty());
    }

    #[test]
    fn the_list_reads_each_domain_with_its_role_and_joined_count() {
        let server = FakeServer::default();
        assert_eq!(
            list(&server).unwrap(),
            Domains {
                domains: vec![Domain {
                    domain: "ibm.com".into(),
                    role: RoomRole::Viewer,
                    created: 5,
                    joined: 4
                }],
                not_set_up: false
            }
        );
    }

    #[test]
    fn a_server_without_domain_sharing_is_read_from_the_list_and_said_when_adding() {
        let server = FakeServer {
            refuse: Some("domains_not_set_up"),
            ..Default::default()
        };
        assert!(list(&server).unwrap().not_set_up);
        let d = tempfile::tempdir().unwrap();
        let e = add(d.path(), "P", &server, "ibm.com", RoomRole::Viewer, &|| {
            true
        })
        .unwrap_err();
        assert_eq!(
            e,
            "Sharing with a domain isn't set up on this server. Invite people by email instead."
        );
        assert!(log(d.path()).is_empty());
    }
}
