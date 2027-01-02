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

import { contactStep, firstSshCommand, hostKeyCommand, type WorkerContact } from "./workerSetupLogic";
const contact = (step: WorkerContact["step"]): WorkerContact => ({ step, address: "Mini.local", fingerprint: "SHA256:abc", key_type: "ssh-ed25519", known_key: false, known_as: null, undo: [] });
it("names the one-time step a new worker Mac needs, by the name it was picked by", () => {
  expect(contactStep(contact("trust"), "Studio Mac mini")?.title).toBe("Is this your Studio Mac mini?");
  expect(contactStep(contact("trust"), "Studio Mac mini")?.say).toContain("(Mini.local)");
  expect(contactStep(contact("changed"), "Studio Mac mini")?.say).toContain("won't connect");
  expect(contactStep(contact("revoked"), "Studio Mac mini")).toEqual({
    title: "Studio Mac mini's key is revoked on this Mac",
    say: "A key Studio Mac mini (Mini.local) offers is marked revoked on this Mac, which means someone took it out of trust, for example after it leaked. Yoke won't trust that Mac's keys or send it your password. Find out why it was revoked before you connect it.",
  });
  expect(contactStep(contact("login"), "Studio Mac mini")?.say).toContain("isn't saved");
  expect([contactStep(contact("ready"), "x"), contactStep(contact("unreachable"), "x")]).toEqual([null, null]);
});

it("says where a key already trusted under another name is saved, and leaves the person to judge it's the same Mac", () => {
  expect(contactStep({ ...contact("trust"), known_key: true, known_as: "100.64.0.7" }, "Studio Mac mini")).toEqual({
    title: "Is this your Studio Mac mini?",
    say: "The key Studio Mac mini (Mini.local) offers is already trusted here as 100.64.0.7. If 100.64.0.7 is this same Mac, trust it under this name too, once. If you're not sure, run the command below on Studio Mac mini: it shows the same key.",
  });
  expect(contactStep({ ...contact("trust"), known_key: true, known_as: "192.168.1.*" }, "Studio Mac mini")?.say).toBe(
    "The key Studio Mac mini (Mini.local) offers is already trusted here for addresses matching 192.168.1.*. To be sure it's this Mac, run the command below on Studio Mac mini: it shows the same key. Then trust it under this name too, once.",
  );
  expect(contactStep({ ...contact("trust"), known_key: true, known_as: null }, "Studio Mac mini")?.say).toBe(
    "The key Studio Mac mini (Mini.local) offers is already trusted here, under a name ssh keeps hashed. To be sure it's this Mac, run the command below on Studio Mac mini: it shows the same key. Then trust it under this name too, once.",
  );
});

it("shows the command that prints the offered key's fingerprint on the worker Mac", () => {
  expect([hostKeyCommand("ssh-ed25519"), hostKeyCommand("ecdsa-sha2-nistp256"), hostKeyCommand("ssh-rsa")]).toEqual([
    "ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub", "ssh-keygen -lf /etc/ssh/ssh_host_ecdsa_key.pub", "ssh-keygen -lf /etc/ssh/ssh_host_rsa_key.pub",
  ]);
});

it("gives a proxied Mac one copyable command that lets ssh itself confirm its key", () => {
  expect(contactStep(contact("proxied"), "Studio")?.say).toContain("through another machine");
  expect(firstSshCommand("ana@studio.local")).toBe("ssh -- ana@studio.local true");
  expect(firstSshCommand("-oProxyCommand=x")).toBe("ssh -- '-oProxyCommand=x' true");
  expect(firstSshCommand("a b")).toBe("ssh -- 'a b' true");
});

it("says why a Mac Yoke won't send the password to has its key set up by the person", () => {
  const own = (no_password: WorkerContact["no_password"]): WorkerContact => ({ ...contact("own_key"), no_password });
  expect(contactStep(own("proxied"), "Studio")).toEqual({
    title: "Set up this Mac's key on Studio yourself",
    say: "Your ssh config reaches Studio through another machine, so Yoke won't send your password there. Put this Mac's SSH key on Studio yourself (ssh-copy-id in Terminal does it), then go on.",
  });
  expect(contactStep(own({ cant_check: "/etc/ssh/ssh_known_hosts" }), "Studio")?.say).toBe(
    "Yoke can't read /etc/ssh/ssh_known_hosts, one of the files ssh uses on this Mac, so it can't tell whether Studio's key was revoked, and won't send your password there. Make that file readable and check this Mac again. Or make sure of the key yourself, put this Mac's SSH key on Studio (ssh-copy-id in Terminal does it), then go on.",
  );
  expect(contactStep(own({ folder: "/etc/ssh/ssh_known_hosts" }), "Studio")?.say).toBe(
    "/etc/ssh/ssh_known_hosts is a folder, but ssh on this Mac expects a file of host keys there, so Yoke can't tell whether Studio's key was revoked, and won't send your password there. Move that folder or change your ssh config, and check this Mac again. Or make sure of the key yourself, put this Mac's SSH key on Studio (ssh-copy-id in Terminal does it), then go on.",
  );
  expect(contactStep(own("keys_unread"), "Studio")?.say).toBe(
    "Yoke couldn't read every key Studio offers, so it can't tell whether one was revoked, and won't send your password there. Check this Mac again. Or make sure of Studio's key yourself, put this Mac's SSH key on Studio (ssh-copy-id in Terminal does it), then go on.",
  );
  expect(contactStep(own("lists_apart"), "Studio")?.say).toBe(
    "Your ssh config names several lists of revoked keys (RevokedHostKeys) for Studio that Yoke can't check together, so it won't send your password there. Make sure of Studio's key yourself, put this Mac's SSH key on Studio (ssh-copy-id in Terminal does it), then go on.",
  );
  expect(contactStep(own("known_hosts_command"), "Studio")?.say).toBe(
    "Your ssh config gets host keys from a command (KnownHostsCommand), which Yoke doesn't run, so it can't tell whether Studio's key was revoked, and won't send your password there. Make sure of the key yourself, put this Mac's SSH key on Studio (ssh-copy-id in Terminal does it), then go on.",
  );
  expect(contactStep(own("not_own_key"), "Studio")?.say).toBe(
    "Yoke sends your password only to a Mac whose key is in your own known_hosts file, and Studio's isn't there; it may be only in this Mac's shared list. Put this Mac's SSH key on Studio yourself (ssh-copy-id in Terminal does it), then go on.",
  );
});
