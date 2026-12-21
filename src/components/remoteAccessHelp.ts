import { call, setMode } from "../app";
import { button, h } from "../dom";
import type { Project } from "../logic";
import type { RemoteAccessHelp } from "../remoteStatus";
import { codeBlock } from "./codeSnippet";
import { withSettingsLinks } from "../settingsLink";

// Retain native disclosure state and keyboard focus when status polling redraws its row.
const guides = new Map<string, HTMLDetailsElement>();
/** Another dialog that is actually showing owns Escape and Tab; a hidden or closed one doesn't. */
function otherModalShown(): boolean {
  return [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')].some((el) =>
    !el.classList.contains("remote-access-guide") && !el.closest('[hidden], [inert], [aria-hidden="true"]')
    && !(el instanceof HTMLDialogElement && !el.open));
}
document.addEventListener("keydown", (e) => {
  if (e.defaultPrevented || (e.key !== "Escape" && e.key !== "Tab")) return;
  const guide = [...guides.values()].find((g) => g.open && g.isConnected);
  if (!guide || otherModalShown()) return;
  e.preventDefault(); e.stopImmediatePropagation();
  if (e.key === "Escape") { guide.open = false; guide.querySelector("summary")?.focus(); }
  else {
    const stops = [...guide.querySelectorAll<HTMLElement>(".remote-access-guide button, .remote-access-guide a[href]")];
    const index = stops.indexOf(document.activeElement as HTMLElement);
    const next = index < 0 ? (e.shiftKey ? stops.length - 1 : 0) : (index + (e.shiftKey ? stops.length - 1 : 1)) % stops.length;
    stops[next]?.focus();
  }
}, true);

export function remoteAccessHelp(p: Project, kind: RemoteAccessHelp): HTMLDetailsElement {
  const key = JSON.stringify([p.id, p.name, p.kitchen.host, kind]);
  const saved = guides.get(key); if (saved) return saved;
  const destination = p.name === p.kitchen.host ? p.name : `${p.name} (${p.kitchen.host})`;
  const guide = h("details", { class: "remote-access-help" }, h("summary", {}, "Connection help"));
  const close = () => { guide.open = false; guide.querySelector("summary")?.focus(); };
  const exit = button("Close", close, "link");
  const body = h("section", { class: "remote-access-guide", role: "dialog", "aria-label": `Connection help for ${p.name}` }, h("header", {}, h("h2", {}, "Connection help"), exit), h("p", {}, `From this Mac → ${destination}`));
  const scrim = h("div", { class: "remote-help-scrim" }, body);
  scrim.addEventListener("click", (e) => { if (e.target === scrim) close(); });
  guide.addEventListener("toggle", () => {
    if (guide.open) { body.setAttribute("aria-modal", "true"); queueMicrotask(() => { if (guide.open) exit.focus(); }); }
    else body.removeAttribute("aria-modal");
  });
  const section = (title: string, ...nodes: HTMLElement[]) => body.append(h("h3", {}, title), ...nodes);
  const text = (s: string) => h("p", {}, s);
  if (kind === "identity") {
    section("Verify the destination’s identity", text("Use the destination Mac’s own screen, or contact its administrator through a separately trusted channel. Do not use the unverified SSH connection as proof of identity."),
      text("On the destination Mac, open Terminal and show the SHA256 fingerprint for the public host key matching the algorithm in the SSH warning. Each command below only reads a public key; a missing file is not a reason to generate a new key."),
      text("ED25519"), codeBlock("ssh-keygen -l -E sha256 -f /etc/ssh/ssh_host_ed25519_key.pub"),
      text("ECDSA"), codeBlock("ssh-keygen -l -E sha256 -f /etc/ssh/ssh_host_ecdsa_key.pub"),
      text("RSA"), codeBlock("ssh-keygen -l -E sha256 -f /etc/ssh/ssh_host_rsa_key.pub"));
    section("Compare before reconnecting", text("On this Mac, compare the key type and complete SHA256 fingerprint with the one in SSH’s warning. An old saved key and a newly offered key can differ; the destination’s independently confirmed fingerprint is the reference."),
      text("If the warning has no fingerprint, ask the administrator to compare the offered key through a trusted diagnostic path. If they do not match, stop. Do not bypass host-key checking or remove the saved key just to connect."),
      text("If a reinstall or approved key replacement explains the change, have the administrator update saved trust only after that comparison. Yoke does not accept a host key for you."));
  } else {
    if (kind === "login") section("On the destination Mac", text(`Ask the administrator of ${destination} to check System Settings → General → Sharing → Remote Login, the intended account, and whether that account is allowed. A login rejection does not identify which key or account is wrong.`), text("Also check the sending side below: a saved username, SSH alias or signing agent can select a different account or key than intended."));
    else if (kind === "access") section("Start with both sides", text("The message does not establish whether access failed on this Mac or at the destination. Check the sending-side setup first; ask the destination administrator to check Remote Login and the intended account only if the connection reaches that Mac."));
    section("On this Mac — the sender", h("p", {}, ...withSettingsLinks("Open Settings → Tool paths on this Mac and check the SSH executable Yoke uses. Confirm that the account running Yoke can execute it and read the SSH configuration and the named key file. Terminal may use a different executable or account.", () => { guide.open = false; })),
      button("Open Settings", () => { guide.open = false; setMode({ kind: "settings" }); }, "link"),
      text("These optional Terminal checks inspect the current account, SSH file metadata and public fingerprints held by the signing agent. They do not change files or permissions. A missing config, known_hosts file or signing agent can be normal."),
      codeBlock("id -un"), codeBlock('ls -ld "$HOME/.ssh" "$HOME/.ssh/config" "$HOME/.ssh/known_hosts"'), codeBlock("ssh-add -l"),
      text("If an error names a key file, inspect that specific file’s owner and access in Finder → Get Info. Ask the Mac’s administrator to repair the named executable, config or key access as appropriate; do not broaden permissions or copy private keys into a report."));
    if (kind === "local") section("Then try again", text("The message names a sending-side access issue. Check it on this Mac first; it does not establish that Remote Login is disabled on the destination. A later account or key rejection may also need destination-account checks."));
    else section("Then try again", text("After the sender and destination account are confirmed, return to the project to read its status again. This guide does not change permissions, authorize a key or start a swarm."));
  }
  // Screen readers announce changes to a live region that already exists, so it stays in place, empty until needed.
  const referenceStatus = h("p", { role: "status", class: "remote-reference-status" });
  body.append(button("OpenSSH key and fingerprint reference", () => {
    referenceStatus.textContent = "";
    void Promise.resolve().then(() => call("open_url", { url: "https://man.openbsd.org/ssh-keygen" })).catch(() => {
      referenceStatus.textContent = "Couldn't open the reference. Try again or check your browser.";
    });
  }, "link remote-reference"), referenceStatus);
  guide.append(scrim); guides.set(key, guide); return guide;
}
