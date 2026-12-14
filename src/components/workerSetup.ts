import { call } from "../app";
import { button, h } from "../dom";
import { workerProblem, type NearbyMac, type WorkerTarget, type WorkerCheck } from "../workerSetupLogic";
import "../workerSetup.css";

/** The worker's own refusals are worded for the person; anything else may be raw tool output. */
function refusal(e: unknown): string | null {
  const error = e as { kind?: unknown; message?: unknown } | null;
  return error?.kind === "refused" && typeof error.message === "string" ? error.message : null;
}

/** The form stays attached to its own operation while the Swarms page refreshes. */
let built: HTMLElement | null = null;
let firstLook: (() => void) | null = null;
/** Looks for the person's other Macs the first time the setup is opened, not on every page build. */
export function workerSetupShown(): void { const run = firstLook; firstLook = null; run?.(); }
export function workerSetup(): HTMLElement {
  if (built) return built;
  const field = (name: string, placeholder: string) => {
    const input = h("input", { placeholder, required: "", autocomplete: "off" }) as HTMLInputElement;
    return { input, label: h("label", {}, name, input) };
  };
  const host = field("Mac address", "you@worker-mac.local");
  host.label.hidden = true;
  const folder = field("Project folder on that Mac", "/Users/you/projects/app");
  const name = field("Swarm name", "Worker swarm");
  const result = h("div", { class: "worker-result", "aria-live": "polite" });
  const macs = h("div", { class: "worker-macs", role: "radiogroup", "aria-label": "Mac to set up" });
  const finding = h("p", { class: "note", "aria-live": "polite" });
  const typeInstead = button("Type its address instead", () => { showAddress(); host.input.focus(); }, "link");
  const lookAgain = button("Look again", () => void look(), "link");
  lookAgain.hidden = true;
  let autoName = "";
  const choose = (m: NearbyMac) => {
    host.input.value = m.host;
    if (!name.input.value.trim() || name.input.value === autoName) name.input.value = autoName = m.name;
  };
  const showAddress = () => { host.label.hidden = false; typeInstead.hidden = true; };
  host.input.addEventListener("input", () => macs.querySelectorAll<HTMLInputElement>("input").forEach(r => r.checked = false));
  let looking = 0;
  async function look() {
    const mine = ++looking;
    finding.textContent = "Looking for Macs on this network…";
    macs.replaceChildren();
    lookAgain.hidden = true;
    let found: NearbyMac[] = [];
    try { const got = await call<NearbyMac[]>("nearby_macs"); if (Array.isArray(got)) found = got; } catch { /* Show the Remote Login help below. */ }
    if (mine !== looking) return;
    lookAgain.hidden = false;
    finding.textContent = found.length
      ? "Pick the Mac to set up. Yoke connects with your account name on this Mac; if it's different there, type its address as name@address instead."
      : "No other Macs found. On the Mac you want to use, open System Settings, then General, then Sharing, and turn on Remote Login. Then look again.";
    if (!found.length) showAddress();
    macs.replaceChildren(...found.map(m => {
      const radio = h("input", { type: "radio", name: "worker-mac", value: m.host }) as HTMLInputElement;
      radio.addEventListener("change", () => choose(m));
      return h("label", { class: "worker-mac" }, radio, h("span", {}, m.name), h("small", {}, m.host));
    }));
    const again = [...macs.querySelectorAll<HTMLInputElement>("input")].find(r => r.value === host.input.value);
    if (again) again.checked = true;
    else if (host.label.hidden) { host.input.value = ""; if (name.input.value === autoName) name.input.value = autoName = ""; }
    if (found.length === 1 && !host.input.value.trim()) { (macs.querySelector("input") as HTMLInputElement).checked = true; choose(found[0]); }
    paint();
  }
  const picker = h("fieldset", { class: "worker-picker" }, h("legend", {}, "Which Mac?"), finding, macs, h("div", { class: "worker-picker-links" }, lookAgain, typeInstead), host.label);
  const form = h("form", { class: "worker-form" }, picker, folder.label, name.label);
  let target: WorkerTarget;
  let current: WorkerCheck | null = null;
  let busy = false;
  let generation = 0;
  let signing = false;
  let awaitingExchange = false;
  let deadline = 0;
  let attemptedStart = false;
  const check = button("Check this Mac", () => void run("worker_check"), "btn");
  const cancel = button("Cancel setup", () => void run("worker_cancel"), "link");
  cancel.hidden = true;
  const error = h("p", { class: "worker-error", role: "alert" });
  // One element for the whole setup, so a redraw never drops a half-typed code. The code is never
  // stored or logged; it is cleared once accepted, on cancel, and whenever the Claude step isn't shown.
  const authCode = h("input", { "aria-label": "Claude sign-in code", autocomplete: "off", placeholder: "Code from the sign-in page" }) as HTMLInputElement;
  const submitCode = () => {
    const code = authCode.value.trim();
    if (!code) { error.textContent = "Paste the code from the Claude sign-in page first."; authCode.focus(); return; }
    void run("worker_login_code", code);
  };
  const paint = () => {
    check.disabled = busy;
    for (const input of [host.input, folder.input, name.input, ...macs.querySelectorAll<HTMLInputElement>("input")]) input.disabled = busy || !!current;
    lookAgain.disabled = typeInstead.disabled = busy || !!current;
    cancel.hidden = !busy && !signing && (!current || current.phase === "running");
    if (!current) { authCode.value = ""; return; }
    const c = current;
    const supervisor = c.provider === "claude";
    if (!(c.phase === "signin" && c.url && supervisor)) authCode.value = "";
    const typing = document.activeElement === authCode;
    const [start, end] = [authCode.selectionStart, authCode.selectionEnd];
    result.replaceChildren(h("div", {},
      c.demo ? h("p", { class: "note" }, "Browser preview — no Mac is contacted.") : null,
      c.tools.length ? h("p", {}, `${c.free_gb.toFixed(1)} GB available`) : null,
      h("ul", { class: "worker-tools" }, ...c.tools.map(t => h("li", {}, h("span", { class: t.ready ? "worker-ready" : "worker-missing" }, t.ready ? "Ready" : "Needed"), t.id))),
      h("p", {}, c.detail),
      c.phase === "blocked" && c.tools.length > 0 && c.free_gb < 6 ? button("Clean old setup downloads", () => void run("worker_cleanup"), "btn") : null,
      c.cleanup_pending ? button("Retry setup", () => void run("worker_start"), "btn primary") : null,
      c.phase === "missing" ? button("Set up this Mac", () => void run("worker_install"), "btn primary") : null,
      c.phase === "signin" && !c.code && !c.url ? button(supervisor ? "Sign in to Claude" : "Sign in to Codex", () => void run("worker_login"), "btn primary") : null,
      c.phase === "signin" && c.url ? h("div", { class: "worker-signin" },
        h("p", {}, supervisor ? "Sign in with your Claude account for the swarm supervisor. Paste the code from the browser here." : "Sign in with your ChatGPT account for Codex workers."),
        c.code ? h("code", {}, c.code) : null,
        button("Open sign-in", () => void call("open_url", { url: c.url }), "btn"),
        supervisor ? h("label", {}, "Claude sign-in code", authCode) : null,
        supervisor ? button("Complete Claude sign-in", submitCode, "btn") : null,
        button("Check sign-in", () => void run("worker_status"), "btn")) : null,
      c.phase === "ready" ? button("Start worker agents", () => void run("worker_start"), "btn primary") : null,
      !busy && c.phase !== "running" ? button("Check again", () => void run("worker_check"), "link") : null,
      c.phase === "running" || c.project || attemptedStart || c.cleanup_pending ? button("Disconnect worker", () => void run("worker_disconnect"), "btn") : null,
      !busy && !signing ? button("Choose another Mac", () => { generation++; authCode.value = ""; signing = false; awaitingExchange = false; attemptedStart = false; current = null; result.replaceChildren(); paint(); }, "link") : null,
    ));
    result.querySelectorAll<HTMLButtonElement>("button").forEach(b => b.disabled = busy);
    if (typing && authCode.isConnected) { authCode.focus(); authCode.setSelectionRange(start, end); }
  };
  async function run(command: string, signinCode?: string) {
    if (busy && command !== "worker_cancel") return;
    if (command === "worker_check") {
      target = { host: host.input.value.trim(), folder: folder.input.value.trim(), name: name.input.value.trim() };
      if (!target.host && host.label.hidden) { showAddress(); error.textContent = "Pick a Mac, or type its address."; return; }
      const problem = workerProblem(target);
      if (problem) { error.textContent = problem; return; }
    }
    if (command === "worker_start") attemptedStart = true;
    if (command === "worker_cancel") authCode.value = "";
    const mine = ++generation;
    busy = true;
    error.textContent = "";
    paint();
    if (busy) error.textContent = command === "worker_install" ? "Setting up tools on your worker Mac…" : "Checking your worker Mac…";
    const previousProvider = current?.provider;
    let succeeded = false;
    try { const next = await call<WorkerCheck>("worker_setup", { target: signinCode ? {...target, signin_code: signinCode} : target, action: command.slice(7) }); if (mine !== generation) return; current = next; if (command === "worker_disconnect") attemptedStart = false; succeeded = true; error.textContent = ""; }
    catch (e) { if (mine !== generation) return; signing = false; awaitingExchange = false;
      const revealed = command === "worker_check" && !host.input.value.includes("@");
      if (command === "worker_check") showAddress();
      if (command === "worker_start") { try { const recovered = await call<WorkerCheck>("worker_setup", {target,action:"status"}); if (mine !== generation) return; current = recovered; } catch { /* Keep the last confirmed facts. */ } }
      // A worker refusal is a complete sentence; the account hint belongs to the generic failure.
      error.textContent = refusal(e) ?? ("This step didn't finish. Check the connection and try again; your files were kept." + (revealed ? " If your account name is different on that Mac, type its address as name@address." : "")); }
    finally { if (mine === generation) { busy = false; paint(); } }
    if (previousProvider && current?.provider !== previousProvider) { signing = false; awaitingExchange = false; }
    // A code corrected while the Mac was answering is newer than the one accepted, so keep it.
    if (command === "worker_login_code" && succeeded && authCode.value.trim() === signinCode) authCode.value = "";
    if (command === "worker_login_code" && succeeded && current?.provider === "claude") { signing = true; awaitingExchange = true; deadline = Date.now() + 600_000; }
    if (command === "worker_login" && succeeded) { awaitingExchange = false; signing = true; deadline = Date.now() + 600_000; }
    if (succeeded && current?.phase === "ready" && ["worker_status", "worker_install"].includes(command)) { signing = false; void run("worker_start"); }
    else if (signing && current?.phase === "signin" && !(current.provider === "claude" && current.url && !awaitingExchange)) setTimeout(() => {
      if (mine !== generation) return;
      if (!built?.isConnected || Date.now() >= deadline) { signing = false; paint(); return; }
      void run("worker_status");
    }, 2000);
    else if (current?.phase !== "signin") signing = false;
    paint();
  }
  form.addEventListener("submit", e => { e.preventDefault(); void run("worker_check"); });
  built = h("section", { class: "worker-setup", "aria-label": "Set up a worker Mac" },
    h("h3", {}, "Set up a worker Mac"),
    h("p", {}, "Yoke checks your other Mac, installs the tools it needs, and starts its agents. You only sign in."),
    h("p", { class: "note" }, "Only Yoke's setup downloads are cleaned up; your files stay put."),
    form, check, cancel, error, result);
  firstLook = () => void look();
  return built;
}
