import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { agentsSeen, featureOf, pageOf, problemOf, settingsFeature } from "./usageLogic";

/** The words `Feature` in usage.rs is written as. */
const featureNames = (rust: string) => rust.slice(rust.indexOf("pub enum Feature {") + 18).split("}")[0]
  .replace(/#\[serde\(rename = "(\w+)"\)\]\s*\w+/g, "$1").split(",").map((n) => n.trim()).filter(Boolean)
  .map((n) => n.replace(/(?!^)[A-Z]/g, "_$&").toLowerCase());

describe("what a command counts as", () => {
  it("names the feature a person used, and nothing for any other command", () => {
    expect(featureOf("memory_save", null)).toBe("memory_saved");
    // Yoke sends, writes and listens by itself too, so these say so where the person acts.
    for (const cmd of ["chat_send", "bead_write", "voice_start"]) expect(featureOf(cmd, "x"), cmd).toBeNull();
    expect(featureOf("resume_all", {})).toBe("stop_used");
    expect(featureOf("chat_history", [])).toBeNull();
    expect(featureOf("usage_count", null)).toBeNull();
    expect(featureOf("toString", null)).toBeNull();
  });

  it("counts a screenshot only when one was taken", () => {
    expect(featureOf("screenshot_take", null)).toBeNull();
    expect(featureOf("screenshot_take", "/tmp/a.png")).toBe("screenshot_taken");
  });

  it("counts nothing for an attempt that came to nothing", () => {
    expect(featureOf("library_add_sketch", null)).toBeNull();
    expect(featureOf("library_add_sketch", { id: "lib-1" })).toBe("sketch_attached");
    expect(featureOf("agent_hire", { state: "problem", message: "Sign in first." })).toBeNull();
    expect(featureOf("agent_hire", { state: "hired" })).toBe("agent_added");
    expect(featureOf("guest_hire", { state: "waiting", name: "ada" })).toBeNull();
    expect(featureOf("guest_hire", { state: "added", name: "ada" })).toBe("agent_added");
    expect(featureOf("guest_hire", { state: "starting", name: "ada" })).toBe("agent_added");
    expect(featureOf("site_deploy", { ok: false, reason: "No index.html." })).toBeNull();
    expect(featureOf("site_deploy", { ok: true })).toBe("preview_deployed");
    expect(featureOf("accountable_set", { changed: false })).toBeNull();
    expect(featureOf("accountable_set", null)).toBe("task_changed");
    // The role's live link, handed out again, has no count of who joined.
    expect(featureOf("room_link", { role: "viewer", joined: null })).toBeNull();
    expect(featureOf("room_link", { role: "viewer", joined: 0 })).toBe("person_invited");
    // Made to copy, when it couldn't be emailed.
    expect(featureOf("room_invite", { id: "i1", link: "https://yoke.is/join/x" })).toBe("person_invited");
    // Opening Share makes the room, with nobody in it.
    expect(featureOf("room_create", { members: [] })).toBeNull();
    // A new link takes two of these: its address, then the item.
    expect(featureOf("item_share_create", { url: "https://yoke.is/s/x", sending: true })).toBeNull();
    expect(featureOf("item_share_create", { url: "https://yoke.is/s/x" })).toBe("item_link_made");
  });

  it("uses only names the Mac takes, and commands it has", () => {
    const rust = readFileSync("src-tauri/src/usage.rs", "utf8");
    const all = featureNames(rust);
    const names = all.filter((n) => !n.startsWith("settings_"));
    const map = readFileSync("src/usageLogic.ts", "utf8").match(/^ {2}([a-z_]+): "([a-z_]+)",$/gm)!.map((l) => l.trim().slice(0, -2).split(': "'));
    // Those counted where the person acts, by file.
    const said = ["src/agentPrompts.ts", "src/board.ts", "src/called.ts", "src/components/agentAsks.ts", "src/components/autonomyDialog.ts", "src/components/jobsDialog.ts", "src/components/boardView.ts", "src/components/composer.ts", "src/components/deployView.ts", "src/components/imageFeedback.ts", "src/components/inboxCard.ts", "src/components/inboxView.ts", "src/components/newChat.ts", "src/components/sitePreview.ts", "src/drag/popover.ts", "src/guestOwner.ts", "src/room.ts", "src/voice/controller.ts"]
      .flatMap((f) => [...readFileSync(f, "utf8").matchAll(/\bused\("([a-z_]+)"\)/g)].map((m) => m[1]));
    expect([...new Set(said)].sort()).toEqual(["autonomy_changed", "inbox_item_answered", "job_changed", "message_sent", "page_made_public", "person_invited", "project_shared", "search", "task_changed", "task_moved", "voice_used"]);
    expect(map.length).toBe(23);
    const mac = readFileSync("src-tauri/src/lib.rs", "utf8") + readFileSync("src-tauri/src/voice/mod.rs", "utf8") + readFileSync("src-tauri/src/support_dm.rs", "utf8");
    for (const [cmd, feature] of map) {
      expect(names, cmd).toContain(feature);
      expect(mac.includes(`fn ${cmd}(`), cmd).toBe(true);
    }
    const pages = ["chat", "board", "library", "memory", "deploy", "shipped", "inbox", "people", "settings"];
    expect([...new Set([...pages, ...map.map(([, f]) => f), ...said])].sort()).toEqual([...names].sort());
  });
});

describe("a section of Settings", () => {
  it("counts by its heading, and each heading has a word the Mac takes", () => {
    expect([settingsFeature("1Password"), settingsFeature("Tool paths on this Mac")]).toEqual(["settings_1password", "settings_tool_paths_on_this_mac"]);
    // Every heading in Settings' own file and those it draws sections from. A new one needs a word in usage.rs,
    // and first on yoke.is's list.
    const settings = readFileSync("src/settings.ts", "utf8");
    const from = [...new Set([...settings.matchAll(/from "\.\/([^"]+)"/g)].map((m) => m[1]))].filter((f) => !f.endsWith(".css") && f !== "components/reportProblem");
    const headings = [settings, ...from.map((f) => readFileSync(`src/${f}.ts`, "utf8"))]
      .flatMap((text) => [...text.matchAll(/h\("h2", \{\}, "([^"]+)"|createElement\("h2"\);\s*title\.textContent = "([^"]+)"/g)].map((m) => m[1] ?? m[2]));
    const words = featureNames(readFileSync("src-tauri/src/usage.rs", "utf8")).filter((n) => n.startsWith("settings_"));
    expect(headings.map(settingsFeature).sort()).toEqual(words.sort());
  });
});

describe("what a command says went wrong", () => {
  it("is a deploy that didn't go through, and nothing for any other answer", () => {
    expect(problemOf("site_deploy", { ok: false, reason: "No index.html." })).toBe("deploy_failed");
    expect(problemOf("site_deploy", { ok: true })).toBeNull();
    expect(problemOf("site_take_down", { ok: false })).toBeNull();
  });
});

describe("the page on screen", () => {
  it("is the view, the Inbox wherever it shows, or none while adding a project or with none to show", () => {
    expect(pageOf({ kind: "view" }, "board", true)).toBe("board");
    expect(pageOf({ kind: "rename", id: "p" }, "board", true)).toBe("board");
    expect(pageOf({ kind: "inbox" }, "board", true)).toBe("inbox");
    expect(pageOf({ kind: "people", person: "you", inbox: true }, "chat", true)).toBe("inbox");
    expect(pageOf({ kind: "people" }, "chat", true)).toBe("people");
    expect(pageOf({ kind: "settings" }, "chat", false)).toBe("settings");
    expect(pageOf({ kind: "add" }, "chat", true)).toBeNull();
    expect(pageOf({ kind: "view" }, "chat", false)).toBeNull();
  });
});

describe("the agents listed", () => {
  it("counts them and names only known kinds, never an agent", () => {
    const statuses = [
      { kitchen_id: "k", agents: [{ name: "ada", backend: "codex" }, { name: "bo", backend: "claude" }, { name: "cy", backend: "ada's own" }] },
      "loading", { kind: "failed", message: "x" }, { agents: [{ name: "di" }] },
    ];
    expect(agentsSeen(statuses.map((s) => ["local", s] as const))).toEqual({ agents: 4, agentKinds: ["claude", "codex"] });
  });

  it("counts an agent once however many projects share its swarm", () => {
    const swarm = (kitchen_id: string) => ({ kitchen_id, agents: ["ada", "bo", "cy"].map((name) => ({ name, backend: "claude" })) });
    expect(agentsSeen([["local", swarm("k")], ["local", swarm("k")]])).toEqual({ agents: 3, agentKinds: ["claude"] });
    expect(agentsSeen([["local", swarm("k")], ["local", swarm("other")], ["mini", swarm("k")]]).agents).toBe(9);
  });
});
