// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
const app = vi.hoisted(() => ({ setMode: vi.fn(), call: vi.fn() }));
vi.mock("../app", () => app);
import { remoteProblemNote } from "./remoteProblem";
import { remoteProblem } from "../remoteStatus";
const p = { id: "help", name: "Pool House iMac", remote_agent: true, folder: "/p", kitchen: { host: "imac", name: "pool" } };
afterEach(() => { document.body.replaceChildren(); vi.unstubAllGlobals(); vi.clearAllMocks(); });
it("offers a persistent identity guide with separately copyable public-key fingerprint checks", async () => {
  const write = vi.fn(async (_s: string) => {}); vi.stubGlobal("navigator", { clipboard: { writeText: write } });
  const problem = remoteProblem(p, { kind: "unreachable", message: "Host key verification failed" })!;
  const note = remoteProblemNote(p, problem); document.body.append(note);
  const guide = note.querySelector("details")!; expect(guide.open).toBe(false); guide.open = true;
  expect(guide.textContent).toContain("separately trusted channel"); expect(guide.textContent).toContain("key type and complete SHA256 fingerprint");
  const commands = [...guide.querySelectorAll(".code-block")]; expect(commands).toHaveLength(3);
  expect(commands.map(c => c.querySelector('code')?.textContent)).toEqual(["ed25519", "ecdsa", "rsa"].map(type => `ssh-keygen -l -E sha256 -f /etc/ssh/ssh_host_${type}_key.pub`));
  for (const block of commands) {
    block.querySelector<HTMLButtonElement>('button[aria-label="Copy code"]')!.click();
    await vi.waitFor(() => expect(write).toHaveBeenLastCalledWith(block.querySelector("code")!.textContent));
  }
  const again = remoteProblemNote(p, problem); expect(again.querySelector("details")).toBe(guide); expect(guide.open).toBe(true);
});
it("shows the command an unconfirmed Mac's error carries as code with a copy button", async () => {
  const write = vi.fn(async (_s: string) => {}); vi.stubGlobal("navigator", { clipboard: { writeText: write } });
  const message = "can't reach imac: imac: Yoke couldn't confirm that the Mac answering is the one this Mac knows as imac. If it is, connect once in Terminal with `ssh -o HostKeyAlias=imac imac.local` and accept its key, then try again.";
  const note = remoteProblemNote(p, remoteProblem(p, { kind: "unreachable", message })!); document.body.append(note);
  expect(note.querySelector(".remote-action")?.textContent).toBe("Verify the identity of Pool House iMac before reconnecting.");
  const chip = note.querySelector(".remote-detail code")!;
  expect(chip.textContent).toBe("ssh -o HostKeyAlias=imac imac.local");
  expect(note.querySelector(".remote-detail")!.textContent).not.toContain("`");
  expect(note.querySelector(".remote-detail")!.textContent).not.toContain("can't reach imac:");
  note.querySelector<HTMLButtonElement>('.remote-detail .code-chip button')!.click();
  await vi.waitFor(() => expect(write).toHaveBeenLastCalledWith("ssh -o HostKeyAlias=imac imac.local"));
  const plain = remoteProblemNote(p, remoteProblem(p, { kind: "unreachable", message: "Host key verification failed" })!);
  expect(plain.querySelector(".remote-detail")).toBeNull();
});
it("places local diagnostics on the sender, links Settings, and never turns a saved address into a shell command", () => {
  const project = { ...p, id: "local-help", name: 'Mac $(touch /tmp/not-real)', kitchen: { ...p.kitchen, host: 'imac; echo unsafe' } };
  const problem = remoteProblem(project, { kind: "unreachable", message: "Permission denied (os error 13)" })!;
  const note = remoteProblemNote(project, problem); document.body.append(note);
  expect(note.textContent).toContain("On this Mac — the sender");
  expect(note.querySelector('.remote-action')?.textContent).toBe("Check SSH setup on this Mac.");
  const commands = [...note.querySelectorAll('code')].map(n => n.textContent!);
  expect(commands).toEqual(["id -un", 'ls -ld "$HOME/.ssh" "$HOME/.ssh/config" "$HOME/.ssh/known_hosts"', "ssh-add -l"]);
  expect(commands.join('\n')).not.toMatch(/unsafe|touch|chmod|chown|StrictHostKeyChecking|ssh-keygen -R/);
  const opened: string[] = [];
  const listen = (e: Event) => opened.push(String((e as CustomEvent).detail));
  window.addEventListener("yoke:open-settings", listen);
  const guide = note.querySelector('details')!; guide.open = true;
  note.querySelector<HTMLAnchorElement>('a.settings-link')!.click();
  window.removeEventListener("yoke:open-settings", listen);
  expect(opened).toEqual(["Tool paths on this Mac"]);
  expect(guide.open).toBe(false);
});
it("distinguishes login help from local OS access and does not add unrelated repair actions", () => {
  const note = remoteProblemNote(p, remoteProblem(p, { kind: "unreachable", message: "Permission denied (publickey)" })!);
  expect(note.textContent).toContain("On the destination Mac"); expect(note.textContent).toContain("On this Mac — the sender");
  expect(note.textContent).toContain("System Settings → General → Sharing → Remote Login");
  expect(remoteProblemNote(p, { label: "Offline", action: "Check the network" }).querySelector('details')).toBeNull();
});
it("closes the visible guide on Escape even when a redraw leaves focus outside it", () => {
  const note = remoteProblemNote({ ...p, id: "escape-guide" }, { label: "Local access", action: "Check this Mac", help: "local" }); document.body.append(note);
  const guide = note.querySelector('details')!; guide.open = true;
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  expect(guide.open).toBe(false); expect(document.activeElement).toBe(guide.querySelector('summary'));
});
it("wraps keyboard focus, respects a different modal and closes on the scrim", () => {
  const note = remoteProblemNote({ ...p, id: "trap-guide" }, { label: "Identity", action: "Compare keys", help: "identity" }); document.body.append(note);
  const guide = note.querySelector('details')!; guide.open = true;
  const stops = [...guide.querySelectorAll<HTMLElement>('.remote-access-guide button')];
  const key = (shiftKey = false) => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true }));
  stops.at(-1)!.focus(); key(); expect(document.activeElement).toBe(stops[0]);
  stops[0].focus(); key(true); expect(document.activeElement).toBe(stops.at(-1));
  document.body.tabIndex = -1; document.body.focus();
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })); expect(document.activeElement).toBe(stops.at(-1));
  document.body.removeAttribute('tabindex');
  const other = document.createElement('div'); other.setAttribute('aria-modal','true'); document.body.append(other);
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); expect(guide.open).toBe(true); other.remove();
  guide.querySelector<HTMLElement>('.remote-help-scrim')!.click(); expect(guide.open).toBe(false); expect(document.activeElement).toBe(guide.querySelector('summary'));
});
it("announces a failed reference open in a status region that is always present, and clears it on retry", async () => {
  const note = remoteProblemNote({ ...p, id: "reference-guide" }, { label: "Identity", action: "Compare keys", help: "identity" }); document.body.append(note);
  const guide = note.querySelector("details")!; guide.open = true;
  const status = guide.querySelector<HTMLElement>('[role="status"]')!;
  // A live region that only appears with its message may not be announced; this one is there, empty, from the start.
  expect(status.hidden).toBe(false); expect(status.textContent).toBe("");
  const reference = [...guide.querySelectorAll("button")].find((b) => b.textContent === "OpenSSH key and fingerprint reference")!;
  app.call.mockRejectedValueOnce(new Error("no browser"));
  reference.click();
  await vi.waitFor(() => expect(status.textContent).toBe("Couldn't open the reference. Try again or check your browser."));
  expect(status.hidden).toBe(false);
  let opened!: () => void;
  app.call.mockImplementationOnce(() => new Promise<void>((resolve) => { opened = resolve; }));
  reference.click();
  expect(status.textContent).toBe("");
  await vi.waitFor(() => expect(app.call).toHaveBeenLastCalledWith("open_url", { url: "https://man.openbsd.org/ssh-keygen" }));
  opened(); await Promise.resolve(); await Promise.resolve();
  expect(status.textContent).toBe("");
});
it("keeps Escape and Tab when another aria-modal element is present but hidden or closed", () => {
  const note = remoteProblemNote({ ...p, id: "hidden-modal-guide" }, { label: "Local access", action: "Check this Mac", help: "local" }); document.body.append(note);
  const hidden = document.createElement("div"); hidden.setAttribute("aria-modal", "true"); hidden.hidden = true;
  const closed = document.createElement("dialog"); closed.setAttribute("aria-modal", "true");
  const tucked = document.createElement("div"); tucked.hidden = true; const inner = document.createElement("div"); inner.setAttribute("aria-modal", "true"); tucked.append(inner);
  document.body.append(hidden, closed, tucked);
  const guide = note.querySelector("details")!; guide.open = true;
  const stops = [...guide.querySelectorAll<HTMLElement>(".remote-access-guide button")];
  stops.at(-1)!.focus();
  document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
  expect(document.activeElement).toBe(stops[0]);
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  expect(guide.open).toBe(false);
});
