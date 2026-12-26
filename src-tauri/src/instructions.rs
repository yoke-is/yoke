//! Agent instructions: the default text new agents start with, a plain file in Yoke's folder,
//! and each agent's own text, which its kitchen keeps. A kitchen with `hire --instructions`
//! keeps each cook's text itself (`kitchen instructions NAME [--set FILE]`). An older one gets a
//! role file per agent in its global roles folder instead, named `yoke-KITCHEN-AGENT`, which a
//! cook hired with that role reads when it starts.

use crate::agents::check_cook;
use crate::bridge::{AgentState, BridgeError, KitchenBridge, Result};
use crate::quote::sh_quote;
use crate::store::{KitchenRef, Project, Store};
use serde::{Deserialize, Serialize};
use std::fs;

/// The default before anyone edits it: kitchen's `eng` role, which Add agent hired with until
/// agents had their own instructions. From plow-pbc/kitchen (`plugin/roles/eng.md`), Apache-2.0.
pub const SEED: &str =
    "Implement and research. Read the named spec section and Done-when clause, then
choose the implementation. Do not expand a chunk with a writing-plans skill.
A bugfix gets a regression test red on the unfixed behavior; other tests go where
they add value. Comments explain code, never the ticket or spec that requested it.
";

const FILE: &str = "agent-instructions.md";

/// The instructions new agents start with: the saved file, or the seed while there is none.
/// A file emptied by hand, or no longer text, also gives the seed, so no agent starts with
/// nothing and Settings still opens to fix it. Any other read error is reported: the saved
/// text is still there, and showing the seed would invite saving over it.
pub fn default_text(store: &Store) -> Result<String> {
    match fs::read_to_string(store.dir().join(FILE)) {
        Ok(text) if !text.trim().is_empty() => Ok(text),
        Ok(_) => Ok(SEED.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(SEED.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::InvalidData => Ok(SEED.to_string()),
        Err(e) => Err(e.into()),
    }
}

pub fn set_default(store: &Store, text: &str) -> Result<()> {
    let text = non_empty(text)?;
    let path = store.dir().join(FILE);
    fs::create_dir_all(store.dir())?;
    let tmp = path.with_extension("md.tmp");
    fs::write(&tmp, text)?;
    Ok(fs::rename(tmp, path)?)
}

fn non_empty(text: &str) -> Result<String> {
    if text.trim().is_empty() {
        return Err(BridgeError::Invalid(
            "Write some instructions first: an agent can't start with none.".into(),
        ));
    }
    Ok(text.trim_end().to_string() + "\n")
}

/// One agent's instructions as the ⋯ menu's dialog shows them.
#[derive(Debug, Serialize, PartialEq)]
pub struct AgentInstructions {
    pub text: String,
    /// The agent has text of its own; else `text` is the default, to start an edit from.
    pub own: bool,
    /// When a saved change reaches the agent.
    pub applies: String,
    /// Why this agent's instructions can't be changed here, when they can't.
    pub locked: Option<String>,
}

fn applies(agent: &AgentState) -> String {
    match agent.backend.as_deref() {
        Some("codex") => {
            "Applies when the agent is added again: Codex keeps the instructions it started with."
        }
        _ => "Applies when the agent next starts.",
    }
    .into()
}

const OLD_KITCHEN: &str = "This agent's swarm can't change an agent's instructions after it starts. Update the swarm runtime, or add the agent again from Yoke.";

/// Start cook `name` with `text`: `hire` is the rest of kitchen's hire command (`["hire",
/// "--cwd", ..., "--", name]`), to which this adds `--instructions`, or on an older kitchen, a
/// role file of the agent's own and `--role`. `may_hire` is asked just before each command that
/// can start the agent; its error ends the hire.
pub fn hire(
    b: &KitchenBridge,
    k: &KitchenRef,
    name: &str,
    hire: &[&str],
    text: &str,
    may_hire: &dyn Fn() -> Result<()>,
) -> Result<()> {
    let mut args = hire.to_vec();
    args.splice(1..1, ["--instructions", "{file}"]);
    may_hire()?;
    match with_text(b, k, &args, text) {
        Err(e) if older(&e) => {
            let role = role_name(k, name);
            write_role(b, k, &role, name, text)?;
            args.splice(1..3, ["--role", role.as_str()]);
            may_hire()?;
            b.kitchen_call(&k.host, &k.name, &args).map(drop)
        }
        r => r.map(drop),
    }
}

/// The agent's own instructions, or the default to start an edit from.
pub fn get(b: &KitchenBridge, project: &Project, cook: &str) -> Result<AgentInstructions> {
    let (k, agent) = cook_of(b, project, cook)?;
    let own = match b.kitchen_call(&k.host, &k.name, &["instructions", "--", cook]) {
        Ok(out) => serde_json::from_str::<Shown>(&out)
            .map_err(|e| BridgeError::Parse(format!("kitchen instructions: {e}")))?
            .instructions
            .map(Ok),
        Err(e) if older(&e) => {
            if agent.role == role_name(&k, cook) {
                Some(read_role(b, &k, &agent.role))
            } else {
                return Ok(AgentInstructions {
                    text: default_text(b.store())?,
                    own: false,
                    applies: applies(&agent),
                    locked: Some(OLD_KITCHEN.into()),
                });
            }
        }
        Err(e) => return Err(e),
    };
    Ok(AgentInstructions {
        own: own.is_some(),
        text: match own {
            Some(text) => text?,
            None => default_text(b.store())?,
        },
        applies: applies(&agent),
        locked: None,
    })
}

#[derive(Deserialize)]
struct Shown {
    instructions: Option<String>,
}

/// Give the agent `text` as its own instructions.
pub fn set(b: &KitchenBridge, project: &Project, cook: &str, text: &str) -> Result<()> {
    let text = non_empty(text)?;
    let (k, agent) = cook_of(b, project, cook)?;
    match with_text(b, &k, &["instructions", cook, "--set", "{file}"], &text) {
        Err(e) if older(&e) => {
            if agent.role != role_name(&k, cook) {
                return Err(BridgeError::Invalid(OLD_KITCHEN.into()));
            }
            write_role(b, &k, &agent.role, cook, &text)
        }
        r => r.map(drop),
    }
}

/// Give the agent the current default as its own instructions.
pub fn reset(b: &KitchenBridge, project: &Project, cook: &str) -> Result<()> {
    set(b, project, cook, &default_text(b.store())?)
}

fn cook_of(b: &KitchenBridge, project: &Project, cook: &str) -> Result<(KitchenRef, AgentState)> {
    check_cook(cook)?;
    let agent = b
        .status(project)?
        .agents
        .into_iter()
        .find(|a| a.name == cook)
        .ok_or_else(|| BridgeError::Invalid(format!("{cook} isn't an agent here any more.")))?;
    if agent.role == "sous" {
        return Err(BridgeError::Invalid(
            "The Concierge's instructions are the swarm's own.".into(),
        ));
    }
    Ok((b.kitchen_of(project)?, agent))
}

/// What a kitchen that predates per-cook instructions says: an older CLI doesn't know the flag
/// or the command, and a newer CLI says so for an older running supervisor.
fn older(e: &BridgeError) -> bool {
    let m = e.to_string();
    [
        "unexpected argument '--instructions'",
        "unrecognized subcommand 'instructions'",
        "doesn't support hire --instructions",
        "doesn't know the request op",
    ]
    .iter()
    .any(|s| m.contains(s))
}

/// `kitchen ARGS` on the kitchen's host, with `text` in a temporary file there whose path
/// takes the place of the `{file}` argument.
fn with_text(b: &KitchenBridge, k: &KitchenRef, args: &[&str], text: &str) -> Result<String> {
    let (sub, rest) = args.split_first().expect("subcommand");
    let mut command = vec![sh_quote(&b.tool(&k.host, "kitchen")?), sh_quote(sub)];
    if !k.name.is_empty() {
        command.extend(["--kitchen".into(), sh_quote(&k.name)]);
    }
    command.extend(rest.iter().map(|a| match *a {
        "{file}" => "\"$t\"".to_string(),
        a => sh_quote(a),
    }));
    let script = format!(
        "t=$(mktemp) || exit 1\nprintf '%s' {} > \"$t\"\n{}\ns=$?\nrm -f \"$t\"\nexit $s\n",
        sh_quote(text),
        command.join(" ")
    );
    let out = b.run_script(&k.host, &script)?;
    if !out.success() {
        let msg = if out.stderr.trim().is_empty() {
            &out.stdout
        } else {
            &out.stderr
        };
        return Err(BridgeError::Failed(format!(
            "kitchen {sub} on {}: {}",
            k.host,
            msg.trim()
        )));
    }
    Ok(out.stdout)
}

/// The role an older kitchen's cook gets for its own instructions: kitchen role names are
/// lowercase letters, digits, `_` and `-`, so a hash of the exact kitchen and agent names keeps
/// `chef`/`x-y`, `chef-x`/`y` and `Bot`/`bot` apart.
pub fn role_name(k: &KitchenRef, cook: &str) -> String {
    use sha2::{Digest, Sha256};
    let slug = |s: &str| {
        s.chars()
            .map(|c| match c.to_ascii_lowercase() {
                c @ ('a'..='z' | '0'..='9' | '_' | '-') => c,
                _ => '-',
            })
            .collect::<String>()
    };
    let hash = Sha256::digest(format!("{}\0{cook}", k.name));
    let tag: String = hash[..8].iter().map(|b| format!("{b:02x}")).collect();
    format!("yoke-{}-{}-{tag}", slug(&k.name), slug(cook))
}

const ROLES: &str = r#""${KITCHEN_HOME:-$HOME/.kitchen}/roles""#;

fn write_role(b: &KitchenBridge, k: &KitchenRef, role: &str, cook: &str, text: &str) -> Result<()> {
    let file = format!(
        "+++\ndescription = \"Yoke keeps this for agent {cook} only; not for other cooks.\"\n+++\n{text}"
    );
    let script = format!(
        "d={ROLES}\nmkdir -p \"$d\" && printf '%s' {} > \"$d\"/{}\n",
        sh_quote(&file),
        sh_quote(&format!("{role}.md"))
    );
    let out = b.run_script(&k.host, &script)?;
    if !out.success() {
        return Err(BridgeError::Failed(format!(
            "writing {role}'s instructions on {}: {}",
            k.host,
            out.stderr.trim()
        )));
    }
    Ok(())
}

/// Puts a global role file `role` with `text` on `host` unless it already has one, so a role
/// file someone wrote there stays as they wrote it.
pub fn keep_role(
    b: &KitchenBridge,
    host: &str,
    role: &str,
    description: &str,
    text: &str,
) -> Result<()> {
    let file = format!("+++\ndescription = \"{description}\"\n+++\n{text}");
    let script = format!(
        "d={ROLES}\nf=\"$d\"/{}\n[ -e \"$f\" ] || {{ mkdir -p \"$d\" && printf '%s' {} > \"$f\"; }}\n",
        sh_quote(&format!("{role}.md")),
        sh_quote(&file),
    );
    let out = b.run_script(host, &script)?;
    if !out.success() {
        return Err(BridgeError::Failed(format!(
            "writing the {role} role on {host}: {}",
            out.stderr.trim()
        )));
    }
    Ok(())
}

fn read_role(b: &KitchenBridge, k: &KitchenRef, role: &str) -> Result<String> {
    let script = format!("cat {ROLES}/{}\n", sh_quote(&format!("{role}.md")));
    let out = b.run_script(&k.host, &script)?;
    if !out.success() {
        return Err(BridgeError::Failed(format!(
            "reading {role}'s instructions on {}: {}",
            k.host,
            out.stderr.trim()
        )));
    }
    Ok(role_body(&out.stdout).to_string())
}

/// A role file's text after its `+++` frontmatter.
fn role_body(file: &str) -> &str {
    file.strip_prefix("+++\n")
        .and_then(|rest| rest.split_once("\n+++\n"))
        .map_or(file, |(_, body)| body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use crate::store::LOCAL;

    const STATUS_TEMPLATE: &str = r#"{"kitchen_id":"i1","agents":[
      {"name":"sous","role":"sous","state":"idle","active":null},
      {"name":"claude-1","role":"_default","state":"idle","active":null,"backend":"claude"},
      {"name":"cx","role":"eng","state":"idle","active":null,"backend":"codex"},
      {"name":"mine","role":"MINE_ROLE","state":"idle","active":null,"backend":"claude"}
    ]}"#;

    fn chef() -> KitchenRef {
        KitchenRef {
            host: "box".into(),
            name: "chef".into(),
        }
    }

    /// The status, with `mine` hired with its own role, as an older kitchen would have it.
    fn status() -> String {
        STATUS_TEMPLATE.replace("MINE_ROLE", &role_name(&chef(), "mine"))
    }

    fn seen(rig: &Rig) -> String {
        fs::read_to_string(rig.dir.path().join("instructions.seen")).unwrap()
    }

    /// The role file an older kitchen on host `box` reads: the fake ssh runs there with
    /// HOME set to the rig's folder.
    fn role_file(rig: &Rig, role: &str) -> std::path::PathBuf {
        rig.dir
            .path()
            .join(".kitchen/roles")
            .join(format!("{role}.md"))
    }

    #[test]
    fn the_default_is_the_seed_until_saved_and_never_empty() {
        let rig = Rig::new();
        let store = rig.bridge.store();
        assert_eq!(default_text(store).unwrap(), SEED);
        set_default(store, "Run the tests.  \n\n").unwrap();
        assert_eq!(default_text(store).unwrap(), "Run the tests.\n");
        assert!(set_default(store, " \n").is_err());
        assert_eq!(default_text(store).unwrap(), "Run the tests.\n");
    }

    #[test]
    fn an_agent_shows_its_own_text_or_the_default_and_when_a_change_applies() {
        let rig = Rig::with_status(&status());
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let got = get(&rig.bridge, &p, "claude-1").unwrap();
        assert_eq!(
            got,
            AgentInstructions {
                text: SEED.into(),
                own: false,
                applies: "Applies when the agent next starts.".into(),
                locked: None,
            }
        );
        assert_eq!(
            rig.calls().last().unwrap(),
            &["instructions", "--kitchen", "chef", "--", "claude-1"]
        );
        fs::write(
            rig.dir.path().join("instructions.json"),
            r#"{"name":"cx","role":"eng","instructions":"Own text.\n"}"#,
        )
        .unwrap();
        let got = get(&rig.bridge, &p, "cx").unwrap();
        assert_eq!((got.text.as_str(), got.own), ("Own text.\n", true));
        assert!(got.applies.contains("added again"), "{}", got.applies);
    }

    #[test]
    fn set_and_reset_give_the_kitchen_the_text() {
        for host in [LOCAL, "box"] {
            let rig = Rig::with_status(&status());
            let p = rig.project(host, "chef", "/work/chef");
            set(&rig.bridge, &p, "claude-1", "Prefer small diffs.").unwrap();
            let mut last = rig.calls().last().unwrap().clone();
            last[5] = "FILE".into();
            assert_eq!(
                last,
                [
                    "instructions",
                    "--kitchen",
                    "chef",
                    "claude-1",
                    "--set",
                    "FILE"
                ]
            );
            assert_eq!(seen(&rig), "Prefer small diffs.\n");
            set_default(rig.bridge.store(), "Default now.").unwrap();
            reset(&rig.bridge, &p, "claude-1").unwrap();
            assert_eq!(seen(&rig), "Default now.\n");
        }
        let rig = Rig::with_status(&status());
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let calls = rig.calls().len();
        assert!(set(&rig.bridge, &p, "claude-1", "  ").is_err());
        assert!(set(&rig.bridge, &p, "sous", "x")
            .unwrap_err()
            .to_string()
            .contains("Concierge"));
        assert!(set(&rig.bridge, &p, "gone", "x")
            .unwrap_err()
            .to_string()
            .contains("isn't an agent"));
        assert!(set(&rig.bridge, &p, "../x", "x").is_err());
        assert!(rig.calls()[calls..].iter().all(|c| c[0] != "instructions"));
    }

    #[test]
    fn an_older_kitchen_gets_a_role_file_of_the_agents_own() {
        let rig = Rig::with_status(&status());
        fs::write(rig.dir.path().join("old-kitchen"), "").unwrap();
        let p = rig.project("box", "chef", "/work/chef");
        let k = rig.bridge.kitchen_of(&p).unwrap();
        hire(
            &rig.bridge,
            &k,
            "mine",
            &["hire", "--cwd", "/work/chef", "--", "mine"],
            "Hired text.\n",
            &|| Ok(()),
        )
        .unwrap();
        assert_eq!(
            rig.calls().last().unwrap(),
            &[
                "hire",
                "--kitchen",
                "chef",
                "--role",
                &role_name(&chef(), "mine"),
                "--cwd",
                "/work/chef",
                "--",
                "mine"
            ]
        );
        let file = role_file(&rig, &role_name(&chef(), "mine"));
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            "+++\ndescription = \"Yoke keeps this for agent mine only; not for other cooks.\"\n+++\nHired text.\n"
        );
        let got = get(&rig.bridge, &p, "mine").unwrap();
        assert_eq!(
            (got.text.as_str(), got.own, got.locked),
            ("Hired text.\n", true, None)
        );
        set(&rig.bridge, &p, "mine", "Edited.").unwrap();
        assert!(fs::read_to_string(&file)
            .unwrap()
            .ends_with("+++\nEdited.\n"));
        // An agent hired with another role can't change until it's added again.
        let got = get(&rig.bridge, &p, "claude-1").unwrap();
        assert_eq!((got.text.as_str(), got.own), (SEED, false));
        assert_eq!(
            got.locked.as_deref(),
            Some("This agent's swarm can't change an agent's instructions after it starts. Update the swarm runtime, or add the agent again from Yoke.")
        );
        assert_eq!(
            set(&rig.bridge, &p, "claude-1", "x")
                .unwrap_err()
                .to_string(),
            OLD_KITCHEN
        );
        assert!(!role_file(&rig, &role_name(&chef(), "claude-1")).exists());
    }

    #[test]
    fn a_blank_or_broken_default_file_gives_the_seed() {
        let rig = Rig::new();
        let store = rig.bridge.store();
        fs::create_dir_all(store.dir()).unwrap();
        fs::write(store.dir().join(FILE), " \n").unwrap();
        assert_eq!(default_text(store).unwrap(), SEED);
        fs::write(store.dir().join(FILE), [0xff, 0xfe]).unwrap();
        assert_eq!(default_text(store).unwrap(), SEED);
        // A file that can't be read at all is an error, not the seed: the saved text is still there.
        fs::remove_file(store.dir().join(FILE)).unwrap();
        fs::create_dir(store.dir().join(FILE)).unwrap();
        assert!(default_text(store).is_err());
    }

    #[test]
    fn an_older_kitchen_keeps_the_rest_of_the_hire() {
        let rig = Rig::with_status(&status());
        fs::write(rig.dir.path().join("old-kitchen"), "").unwrap();
        let p = rig.project("box", "chef", "/work/chef");
        let k = rig.bridge.kitchen_of(&p).unwrap();
        let rest = ["hire", "--cwd", "/w", "--account", "01acc", "--", "mine"];
        hire(&rig.bridge, &k, "mine", &rest, "x", &|| Ok(())).unwrap();
        let role = role_name(&chef(), "mine");
        assert_eq!(
            rig.calls().last().unwrap(),
            &[
                "hire",
                "--kitchen",
                "chef",
                "--role",
                &role,
                "--cwd",
                "/w",
                "--account",
                "01acc",
                "--",
                "mine"
            ]
        );
    }

    #[test]
    fn an_unreachable_host_says_so() {
        let rig = Rig::with_status(&status());
        let p = rig.project("down", "chef", "/work/chef");
        let k = KitchenRef {
            host: "down".into(),
            name: "chef".into(),
        };
        let err = hire(
            &rig.bridge,
            &k,
            "mine",
            &["hire", "--", "mine"],
            "x",
            &|| Ok(()),
        )
        .unwrap_err();
        assert!(matches!(err, BridgeError::Unreachable(_)), "{err:?}");
        assert!(matches!(
            set(&rig.bridge, &p, "mine", "x").unwrap_err(),
            BridgeError::Unreachable(_)
        ));
    }

    #[test]
    fn only_a_kitchen_that_predates_instructions_falls_back() {
        for m in [
            "kitchen hire on box: error: unexpected argument '--instructions' found",
            "kitchen instructions on box: error: unrecognized subcommand 'instructions'",
            "kitchen hire on box: The running supervisor doesn't support hire --instructions. Restart it",
            "kitchen instructions on box: UNSUPPORTED: this kitchen doesn't know the request op \"instructions\".",
        ] {
            assert!(older(&BridgeError::Failed(m.into())), "{m}");
        }
        assert!(!older(&BridgeError::Failed(
            "kitchen hire on box: agent already running".into()
        )));
        assert!(!older(&BridgeError::Unreachable("box".into())));
    }

    #[test]
    fn role_names_are_what_kitchen_accepts_and_bodies_drop_the_frontmatter() {
        let k = |name: &str| KitchenRef {
            host: LOCAL.into(),
            name: name.into(),
        };
        let name = role_name(&k("Chef Kitchen"), "Claude_1");
        assert!(name.starts_with("yoke-chef-kitchen-claude_1-"), "{name}");
        assert!(
            name.bytes()
                .all(|c| matches!(c, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'-')),
            "{name}"
        );
        assert_eq!(name, role_name(&k("Chef Kitchen"), "Claude_1"));
        // Names that slug alike still get roles of their own.
        assert_ne!(role_name(&k("chef"), "x-y"), role_name(&k("chef-x"), "y"));
        assert_ne!(role_name(&k("chef"), "Bot"), role_name(&k("chef"), "bot"));
        assert_eq!(role_body("+++\ndescription = \"d\"\n+++\nBody\n"), "Body\n");
        assert_eq!(role_body("No frontmatter\n"), "No frontmatter\n");
    }
}
