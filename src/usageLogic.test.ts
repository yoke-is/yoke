import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { agentsSeen, featureOf, pageOf } from "./usageLogic";

describe("what a command counts as", () => {
  it("names the feature a person used, and nothing for any other command", () => {
    expect(featureOf("chat_send", null)).toBe("message_sent");
    expect(featureOf("resume_all", {})).toBe("stop_used");
    expect(featureOf("chat_history", [])).toBeNull();
    expect(featureOf("usage_count", null)).toBeNull();
    expect(featureOf("toString", null)).toBeNull();
  });

  it("counts a screenshot only when one was taken", () => {
    expect(featureOf("screenshot_take", null)).toBeNull();
    expect(featureOf("screenshot_take", "/tmp/a.png")).toBe("screenshot_taken");
  });

  it("uses only names the Mac takes, and commands it has", () => {
    const rust = readFileSync("src-tauri/src/usage.rs", "utf8");
    const names = rust.slice(rust.indexOf("pub enum Feature {") + 18).split("}")[0].split(",").map((n) => n.trim()).filter(Boolean)
      .map((n) => n.replace(/(?!^)[A-Z]/g, "_$&").toLowerCase());
    const map = readFileSync("src/usageLogic.ts", "utf8").match(/^ {2}([a-z_]+): "([a-z_]+)",$/gm)!.map((l) => l.trim().slice(0, -2).split(': "'));
    expect(map.length).toBe(20);
    const mac = readFileSync("src-tauri/src/lib.rs", "utf8") + readFileSync("src-tauri/src/voice/mod.rs", "utf8");
    for (const [cmd, feature] of map) {
      expect(names, cmd).toContain(feature);
      expect(mac, cmd).toContain(`fn ${cmd}`);
    }
    const pages = ["chat", "board", "library", "memory", "deploy", "shipped", "inbox", "people", "settings"];
    expect([...new Set([...pages, ...map.map(([, f]) => f)])].sort()).toEqual([...names].sort());
  });
});

describe("the page on screen", () => {
  it("is the view, the Inbox wherever it shows, or none while adding a project", () => {
    expect(pageOf({ kind: "view" }, "board")).toBe("board");
    expect(pageOf({ kind: "inbox" }, "board")).toBe("inbox");
    expect(pageOf({ kind: "people", person: "you", inbox: true }, "chat")).toBe("inbox");
    expect(pageOf({ kind: "people" }, "chat")).toBe("people");
    expect(pageOf({ kind: "settings" }, "chat")).toBe("settings");
    expect(pageOf({ kind: "add" }, "chat")).toBeNull();
  });
});

describe("the agents listed", () => {
  it("counts them and names only known kinds, never an agent", () => {
    const statuses = [
      { kitchen_id: "k", agents: [{ name: "ada", backend: "codex" }, { name: "bo", backend: "claude" }, { name: "cy", backend: "ada's own" }] },
      "loading", { kind: "failed", message: "x" }, { agents: [{ name: "di" }] },
    ];
    expect(agentsSeen(statuses)).toEqual({ agents: 4, agentKinds: ["claude", "codex"] });
  });
});
