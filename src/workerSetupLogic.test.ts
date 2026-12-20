import { expect, it } from "vitest";
import { parentFolder } from "./workerSetupLogic";
it("goes up one folder and stops at the top", () => {
  expect(parentFolder("/Users/fake/Projects")).toBe("/Users/fake");
  expect(parentFolder("/Users")).toBe("/");
  expect(parentFolder("/")).toBeNull();
});
import { macLabel, signinStep } from "./workerSetupLogic";
const base = { phase: "signin" as const, tools: [], free_gb: 40, detail: "" };
it("names a picked Mac by its name and a typed one by its address", () => {
  const picked = { name: "Pool House iMac", host: "Pool-House-iMac.local" };
  expect(macLabel("Pool-House-iMac.local", picked)).toBe("Pool House iMac");
  expect(macLabel("me@studio.local", picked)).toBe("studio.local");
  expect(macLabel("studio.local", null)).toBe("studio.local");
});
it("says which app and which Mac at every sign-in step, and explains the code", () => {
  const mac = "Pool House iMac";
  const codexStart = signinStep({ ...base, provider: "codex" }, mac, { exchanging: false, timedOut: false });
  expect(codexStart).toMatchObject({ stage: "start", title: "Sign in to Codex for Pool House iMac" });
  expect(codexStart.say).toContain("ChatGPT account");
  const claudeStart = signinStep(base, mac, { exchanging: false, timedOut: false });
  expect(claudeStart.title).toBe("Sign in to Codex for Pool House iMac");
  const claudeFirst = signinStep({ ...base, provider: "claude" }, mac, { exchanging: false, timedOut: false });
  expect(claudeFirst.title).toBe("Sign in to Claude for Pool House iMac");
  expect(claudeFirst.say).toContain("If the worker agents need a Codex sign-in too");
  const code = signinStep({ ...base, provider: "codex", url: "https://x", code: "ABCD-1234" }, mac, { exchanging: false, timedOut: false });
  expect(code.stage).toBe("waiting");
  expect(code.say).toMatch(/type this code/i);
  expect(code.say).toMatch(/checks on its own/);
  // Every step says the sign-in happens on this Mac, not on the worker.
  for (const s of [codexStart, claudeFirst, code, signinStep({ ...base, provider: "claude", url: "https://x" }, mac, { exchanging: false, timedOut: false })]) expect(s.say).toContain("nothing to do on Pool House iMac");
  expect(signinStep({ ...base, provider: "claude", url: "https://x" }, mac, { exchanging: false, timedOut: false })).toMatchObject({ stage: "paste" });
  expect(signinStep({ ...base, provider: "claude", url: "https://x" }, mac, { exchanging: true, timedOut: false })).toMatchObject({ stage: "exchanging", title: "Finishing your Claude sign-in for Pool House iMac" });
  expect(signinStep({ ...base, provider: "codex", url: "https://x", code: "A" }, mac, { exchanging: false, timedOut: true }).stage).toBe("timedOut");
  for (const s of [codexStart, code]) expect(`${s.title} ${s.say}`).not.toMatch(/check sign-in|check again/i);
});
import { readFileSync } from "node:fs";
import { keyCopyCommand, workerFix } from "./workerSetupLogic";
it("knows which worker refusals come with a fix, by the openings bridge.rs writes", () => {
  const rust = readFileSync(new URL("../src-tauri/src/bridge.rs", import.meta.url), "utf8");
  const opening = (name: string) => rust.match(new RegExp(`const ${name}: &str = "([^.]+\\.)`))![1];
  expect(workerFix(opening("WORKER_REMOTE_LOGIN_OFF"))).toBe("remote_login");
  expect(workerFix(opening("WORKER_SIGNIN_SAME_NAME"))).toBe("key");
  expect(workerFix(opening("WORKER_SIGNIN_TYPED_NAME"))).toBe("key");
  for (const other of ["WORKER_ASLEEP", "WORKER_NOT_FOUND"]) expect(workerFix(opening(other))).toBeNull();
  expect(workerFix(null)).toBeNull();
});
it("puts this Mac's key on a plain address in one line, and offers none for any other", () => {
  expect(keyCopyCommand("pat@mini.local")).toBe("test -f ~/.ssh/id_ed25519 || ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/id_ed25519; ssh-copy-id -i ~/.ssh/id_ed25519.pub pat@mini.local");
  expect(keyCopyCommand("-oProxyCommand=x")).toBeNull();
  expect(keyCopyCommand("me@-oProxyCommand=x")).toBeNull();
  expect(keyCopyCommand("a b'c")).toBeNull();
  expect(keyCopyCommand("mini.local\nrm")).toBeNull();
});
