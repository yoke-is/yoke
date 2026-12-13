import { call } from "../app";
import { button, h } from "../dom";
import { workerProblem, type WorkerTarget, type WorkerCheck } from "../workerSetupLogic";
import "../workerSetup.css";

/** The form stays attached to its own operation while the Swarms page refreshes. */
let built: HTMLElement | null = null;
export function workerSetup(): HTMLElement {
  if (built) return built;
  const field = (name: string, placeholder: string) => {
    const input = h("input", { placeholder, required: "", autocomplete: "off" }) as HTMLInputElement;
    return { input, label: h("label", {}, name, input) };
  };
  const host = field("Mac SSH address", "you@worker-mac.local");
  const folder = field("Project folder on that Mac", "/Users/you/projects/app");
  const name = field("Swarm name", "Worker swarm");
  const result = h("div", { class: "worker-result", "aria-live": "polite" });
  const form = h("form", { class: "worker-form" }, host.label, folder.label, name.label);
  let target: WorkerTarget;
  let current: WorkerCheck | null = null;
  let busy = false;
  let generation = 0;
  let signing = false;
  let deadline = 0;
  let attemptedStart = false;
  const check = button("Check this Mac", () => void run("worker_check"), "btn");
  const cancel = button("Cancel setup", () => void run("worker_cancel"), "link");
  cancel.hidden = true;
  const error = h("p", { class: "worker-error", role: "alert" });
  const paint = () => {
    check.disabled = busy;
    for (const input of [host.input, folder.input, name.input]) input.disabled = busy || !!current;
    cancel.hidden = !busy && !signing;
    if (!current) return;
    const c = current;
    result.replaceChildren(h("div", {},
      c.demo ? h("p", { class: "note" }, "Browser preview — no Mac is contacted.") : null,
      c.tools.length ? h("p", {}, `${c.free_gb.toFixed(1)} GB available`) : null,
      h("ul", { class: "worker-tools" }, ...c.tools.map(t => h("li", {}, h("span", { class: t.ready ? "worker-ready" : "worker-missing" }, t.ready ? "Ready" : "Needed"), t.id))),
      h("p", {}, c.detail),
      c.phase === "blocked" && c.tools.length > 0 && c.free_gb < 6 ? button("Clean old setup downloads", () => void run("worker_cleanup"), "btn") : null,
      c.phase === "missing" ? button("Set up this Mac", () => void run("worker_install"), "btn primary") : null,
      c.phase === "signin" && !c.code ? button("Sign in to Codex", () => void run("worker_login"), "btn primary") : null,
      c.phase === "signin" && c.code ? h("div", { class: "worker-signin" }, h("p", {}, "Your only step: sign in with your ChatGPT account."), h("code", {}, c.code), button("Open sign-in", () => void call("open_url", { url: c.url }), "btn"), button("Check sign-in", () => void run("worker_status"), "btn")) : null,
      c.phase === "ready" ? button("Start worker agents", () => void run("worker_start"), "btn primary") : null,
      !busy && c.phase !== "running" ? button("Check again", () => void run("worker_check"), "link") : null,
      c.phase === "running" || c.project || attemptedStart ? button("Disconnect worker", () => void run("worker_disconnect"), "btn") : null,
      !busy ? button("Choose another Mac", () => { generation++; signing = false; attemptedStart = false; current = null; result.replaceChildren(); paint(); }, "link") : null,
    ));
    result.querySelectorAll<HTMLButtonElement>("button").forEach(b => b.disabled = busy);
  };
  async function run(command: string) {
    if (busy && command !== "worker_cancel") return;
    if (command === "worker_check") {
      target = { host: host.input.value.trim(), folder: folder.input.value.trim(), name: name.input.value.trim() };
      const problem = workerProblem(target);
      if (problem) { error.textContent = problem; return; }
    }
    if (command === "worker_start") attemptedStart = true;
    const mine = ++generation;
    busy = true;
    error.textContent = "";
    paint();
    if (busy) error.textContent = command === "worker_install" ? "Setting up tools on your worker Mac…" : "Checking your worker Mac…";
    let succeeded = false;
    try { const next = await call<WorkerCheck>("worker_setup", { target, action: command.slice(7) }); if (mine !== generation) return; current = next; if (command === "worker_disconnect") attemptedStart = false; succeeded = true; error.textContent = ""; }
    catch { if (mine !== generation) return; signing = false;
      if (command === "worker_start") { try { const recovered = await call<WorkerCheck>("worker_setup", {target,action:"status"}); if (mine !== generation) return; current = recovered; } catch { /* Keep the last confirmed facts. */ } }
      error.textContent = "This step didn't finish. Check the connection and try again; your files were kept."; }
    finally { if (mine === generation) { busy = false; paint(); } }
    if (command === "worker_login" && succeeded) { signing = true; deadline = Date.now() + 600_000; }
    if (succeeded && current?.phase === "ready" && ["worker_status", "worker_install"].includes(command)) { signing = false; void run("worker_start"); }
    else if (signing && current?.phase === "signin") setTimeout(() => {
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
    h("p", { class: "note" }, "Use a Mac already reachable over SSH. Only Yoke's setup downloads are cleaned up; your files stay put."),
    form, check, cancel, error, result);
  return built;
}
