import { call } from "../app";
import { button, h } from "../dom";
import { CONTACT_UNDO, contactStep, firstSshCommand, hostKeyCommand, keyCopyCommand, macLabel, parentFolder, REMOTE_LOGIN_COMMAND, signinStep, workerFix, workerProblem, type NearbyMac, type WorkerContact, type WorkerDefaultFolder, type WorkerFolders, type WorkerTarget, type WorkerCheck, unreadableHistory, WORKER_FOLDER } from "../workerSetupLogic";
import { codeBlock } from "./codeSnippet";
import { copyButton } from "./copyButton";
import "../workerSetup.css";

/** The row for the Yoke app itself, the one no worker needs (`APP` in worker.rs). */
const YOKE_APP = "Yoke app";

/** The worker's own refusals are worded for the person; anything else may be raw tool output. */
function refusal(e: unknown): string | null {
  const error = e as { kind?: unknown; message?: unknown } | null;
  return error?.kind === "refused" && typeof error.message === "string" ? error.message : null;
}

/** Where Remote Login's switch is, drawn as System Settings shows it. The other two Sharing
 *  services are named because they are the ones people turn on instead; their switches don't matter. */
function remoteLoginPicture(): HTMLElement {
  const row = (name: string, on: boolean) => h("div", { class: `worker-pic-row${on ? " on" : ""}` }, h("span", {}, name), on ? h("span", { class: "worker-pic-switch" }) : null);
  return h("div", { class: "worker-pic", role: "img", "aria-label": "System Settings, General, Sharing, with Remote Login turned on" },
    h("div", { class: "worker-pic-path" }, "System Settings › General › Sharing"),
    row("Screen Sharing", false), row("Remote Management", false), row("Remote Login", true));
}
/** The fix a refusal comes with, for the Mac at `host`: nothing for one without a fix. */
function fixFor(message: string | null, host: string): HTMLElement[] {
  const fix = workerFix(message);
  if (fix === "remote_login") return [remoteLoginPicture(), h("p", { class: "note" }, "Or, on that Mac, run this in Terminal. It asks for that Mac's password; if it says Terminal needs Full Disk Access, use System Settings instead."), codeBlock(REMOTE_LOGIN_COMMAND)];
  const line = fix === "key" ? keyCopyCommand(host) : null;
  if (line) return [h("p", { class: "note" }, "If the account name is right, let this Mac in with its key: run this once in Terminal on this Mac. It asks for that Mac's password once, so that Mac needs password sign-in on."), codeBlock(line)];
  return [];
}

/** The form stays attached to its own operation while the Macs list in Settings refreshes. */
let built: HTMLElement | null = null;
let firstLook: (() => void) | null = null;
/** Looks for the person's other Macs the first time the setup is opened, not on every page build. */
export function workerSetupShown(): void { const run = firstLook; firstLook = null; run?.(); }
/** Opens Add agents for the Mac kept as `project`, at one of its two parts. Answers why it couldn't, or null. */
export type AddOnMac = (project: string, part: "providers" | "existing") => Promise<string | null>;

export function workerSetup(addOnMac?: AddOnMac): HTMLElement {
  if (built) return built;
  const field = (name: string, placeholder: string, required = true) => {
    const input = h("input", { placeholder, ...(required ? { required: "" } : {}), autocomplete: "off" }) as HTMLInputElement;
    return { input, label: h("label", {}, name, input) };
  };
  const host = field("Mac address", "you@worker-mac.local");
  host.label.hidden = true;
  // Left empty, setup uses ~/Projects on that Mac and makes it when it isn't there.
  const folder = field("Project folder on that Mac", "~/Projects", false);
  const madeFolder = h("p", { class: "note worker-made-folder", "aria-live": "polite" });
  /** The ~/Projects path setup filled in, so picking another Mac works it out again there. */
  let autoFolder = "";
  const forgetAutoFolder = () => { if (autoFolder && folder.input.value === autoFolder) folder.input.value = ""; autoFolder = ""; madeFolder.textContent = ""; };
  const name = field("Swarm name", "Worker swarm");
  const result = h("div", { class: "worker-result", "aria-live": "polite" });
  const browser = h("div", { class: "worker-browser", "aria-label": "Folders on that Mac" });
  browser.hidden = true;
  let browsing = 0;
  const closeBrowser = () => { browsing++; browser.hidden = true; browser.replaceChildren(); };
  const macs = h("div", { class: "worker-macs", role: "radiogroup", "aria-label": "Mac to set up" });
  const finding = h("p", { class: "note", "aria-live": "polite" });
  const typeInstead = button("Type its address instead", () => { showAddress(); host.input.focus(); }, "link");
  const lookAgain = button("Look again", () => void look(), "link");
  lookAgain.hidden = true;
  let autoName = "";
  let picked: NearbyMac | null = null;
  const choose = (m: NearbyMac) => {
    picked = m;
    if (host.input.value !== m.host) { forgetContact(); closeBrowser(); forgetAutoFolder(); }
    host.input.value = m.host;
    if (!name.input.value.trim() || name.input.value === autoName) name.input.value = autoName = m.name;
  };
  const showAddress = () => { host.label.hidden = false; typeInstead.hidden = true; };
  folder.input.addEventListener("input", () => { autoFolder = ""; madeFolder.textContent = ""; });
  host.input.addEventListener("input", () => { picked = null; forgetContact(); closeBrowser(); forgetAutoFolder(); macs.querySelectorAll<HTMLInputElement>("input").forEach(r => r.checked = false); });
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
      return h("label", { class: "worker-mac" }, radio, h("span", {}, m.name), h("small", {}, m.via === "tailscale" ? `${m.host}, over Tailscale` : m.host));
    }));
    const again = [...macs.querySelectorAll<HTMLInputElement>("input")].find(r => r.value === host.input.value);
    if (again) again.checked = true;
    else if (host.label.hidden) { if (host.input.value) closeBrowser(); host.input.value = ""; if (name.input.value === autoName) name.input.value = autoName = ""; }
    if (found.length === 1 && !host.input.value.trim()) { (macs.querySelector("input") as HTMLInputElement).checked = true; choose(found[0]); }
    paint();
  }
  const picker = h("fieldset", { class: "worker-picker" }, h("legend", {}, "Which Mac?"), finding, macs, h("div", { class: "worker-picker-links" }, lookAgain, typeInstead), host.label);
  async function openFolder(typed: string) {
    const path = typed.startsWith("/") ? typed : "";
    const where = host.input.value.trim();
    if (!where) { error.textContent = "Pick a Mac first."; return; }
    const mine = ++browsing;
    error.textContent = "";
    browser.hidden = false;
    browser.replaceChildren(h("p", { class: "note" }, "Opening folders on that Mac…"));
    try {
      const got = await call<WorkerFolders>("worker_folders", { host: where, path });
      if (mine !== browsing) return;
      const up = parentFolder(got.path);
      const inside = (f: string) => `${got.path === "/" ? "" : got.path}/${f}`;
      browser.replaceChildren(
        h("p", { class: "worker-path" }, got.path),
        h("div", { class: "worker-folders" },
          up ? button("Up one folder", () => void openFolder(up), "worker-folder worker-up") : null,
          ...got.folders.map(f => button(f, () => void openFolder(inside(f)), "worker-folder"))),
        ...(got.folders.length ? [] : [h("p", { class: "note" }, "No folders inside this one.")]),
        h("div", { class: "worker-browser-actions" },
          button("Use this folder", () => { folder.input.value = got.path; autoFolder = ""; madeFolder.textContent = ""; closeBrowser(); }, "btn primary"),
          button("Close", closeBrowser, "link")));
    } catch (e) {
      if (mine !== browsing) return;
      const up = path ? parentFolder(path) : null;
      const said = refusal(e);
      browser.replaceChildren(
        h("p", {}, said ?? (path
          ? "Yoke couldn't open that folder. Check that the Mac is on with Remote Login turned on and that the folder exists there, or type the folder's path."
          : "Yoke couldn't open folders on that Mac. Check that it's on with Remote Login turned on, or type the folder's path.")),
        ...fixFor(said, where),
        button("Try again", () => void openFolder(path), "link"),
        ...(up ? [button("Up one folder", () => void openFolder(up), "link")] : []),
        ...(path ? [button("Start from the home folder", () => void openFolder(""), "link")] : []),
        button("Close", closeBrowser, "link"));
    }
  }
  const browse = button("Choose a folder", () => void openFolder(folder.input.value.trim()), "btn");
  const form = h("form", { class: "worker-form" }, picker, folder.label, madeFolder, h("div", { class: "worker-browse" }, browse, browser), name.label);
  let target: WorkerTarget;
  let current: WorkerCheck | null = null;
  let busy = false;
  /** Asking the Mac for ~/Projects: nothing of setup's runs there yet, so there is nothing to cancel. */
  let makingFolder = false;
  /** A background check for the sign-in is waiting on the worker: other commands wait, the link and Copy don't. */
  let checking = false;
  let generation = 0;
  let signing = false;
  let awaitingExchange = false;
  let deadline = 0;
  /** Yoke stopped polling a sign-in (ten minutes passed, or a check failed) and says so. */
  let timedOut = false;
  const WAIT_MS = 600_000;
  const wait = () => { signing = true; timedOut = false; deadline = Date.now() + WAIT_MS; };
  /** The sign-in page didn't open; said in the step itself so a later check doesn't wipe it. */
  let noBrowser = false;
  const openSignin = (url: string) => call("open_url", { url }).then(() => { noBrowser = false; paint(); }, () => { noBrowser = true; paint(); });
  let mac = "";
  let attemptedStart = false;
  /** What a Start still running will answer, for a Cancel to show; null once it has been shown or another step is taken. */
  let starting: Promise<WorkerCheck> | null = null;
  // Made once, so a redraw while Yoke checks for the sign-in never swaps them out from under a click.
  const reopen = button("Open the sign-in page again", () => { if (current?.url) void openSignin(current.url); }, "link");
  const codeCopy = copyButton(() => current?.code ?? "", "Copy the sign-in code");
  codeCopy.classList.add("worker-code-copy");
  const macCopy = copyButton(() => target?.host ?? "", "Copy the Mac's address");
  macCopy.classList.add("worker-mac-copy");
  const check = button("Check this Mac", () => void run("worker_check"), "btn");
  const cancel = button("Cancel setup", () => void run("worker_cancel"), "link");
  cancel.hidden = true;
  const error = h("p", { class: "worker-error", role: "alert" });
  /** What fixes the refusal `error` shows, when it has a fix. */
  const fix = h("div", { class: "worker-fix" });
  /** The one-time step a Mac needs before setup can check it, while Yoke shows it. */
  let reach: WorkerContact | null = null;
  /** The address `reach` was asked for: a step for another Mac is never shown or acted on. */
  let reachFor = "";
  const shownHost = () => host.input.value.trim();
  const reachHere = () => (reach && reachFor === shownHost() ? reach : null);
  /** The person chose to set up the key login themselves, so setup's own check explains it. */
  let ownKey = false;
  const contactBox = h("div", { class: "worker-contact", "aria-live": "polite" });
  // Never kept anywhere but this field; cleared as it is sent, and whenever the step isn't shown.
  const password = h("input", { type: "password", class: "worker-password", "aria-label": "Password on that Mac", autocomplete: "off" }) as HTMLInputElement;
  async function contactAction(command: "worker_trust" | "worker_authorize" | "worker_contact_undo", args: Record<string, unknown>) {
    if (busy) return;
    // The password goes only to the Mac shown, and only while its login step is the one on screen.
    if (command === "worker_authorize" && (reachHere()?.step !== "login" || target?.host !== shownHost())) { forgetContact(); return; }
    const mine = ++generation;
    busy = true;
    error.textContent = "";
    paint();
    if (command === "worker_authorize") password.value = "";
    const asked = target.host;
    try {
      const next = await call<WorkerContact>(command, { host: asked, ...args });
      if (mine !== generation) return;
      reach = next; reachFor = asked;
      // A check made before an undo no longer says how that Mac stands.
      if (command === "worker_contact_undo") { current = null; result.replaceChildren(); }
    } catch (e) {
      if (mine === generation) error.textContent = refusal(e) ?? "That step didn't finish. Check the connection and try again.";
      // A failed connect may still have added this Mac's key there; ask again so its undo shows.
      if (mine === generation && command === "worker_authorize") {
        const again = await call<WorkerContact>("worker_contact", { host: asked }).catch(() => null);
        if (mine === generation && again) { reach = again; reachFor = asked; }
      }
    }
    finally { if (mine === generation) { busy = false; paint(); } }
    if (mine === generation && reach && (reach.step === "ready" || reach.step === "unreachable") && command !== "worker_contact_undo") void run("worker_check");
  }
  const paintContact = () => {
    const here = reachHere();
    const step = here ? contactStep(here, mac) : null;
    if (!step || current) password.value = "";
    // Either undo cuts this Mac off from that Mac, so neither is offered while its workers run.
    const undo = current?.phase === "running" ? [] : here?.undo ?? [];
    contactBox.replaceChildren(...[
      step ? h("div", { class: "worker-contact-step" },
        h("h4", {}, step.title),
        h("p", {}, step.say),
        here!.step === "trust" ? h("p", { class: "worker-fingerprint" }, h("code", { "aria-label": "Key the Mac offers" }, here!.fingerprint ?? "")) : null,
        here!.step === "trust" ? h("p", { class: "worker-key-command" }, h("code", {}, hostKeyCommand(here!.key_type)), copyButton(() => hostKeyCommand(here!.key_type), "Copy command")) : null,
        here!.step === "trust" ? button("Trust this Mac", () => void contactAction("worker_trust", { fingerprint: here!.fingerprint }), "btn primary worker-trust") : null,
        here!.step === "proxied" ? h("p", { class: "worker-first-ssh" }, h("code", {}, firstSshCommand(here!.address)), copyButton(() => firstSshCommand(here!.address), "Copy command")) : null,
        here!.step === "proxied" ? button("Check again", () => { reach = null; void run("worker_check"); }, "btn worker-contact-again") : null,
        here!.step === "login" ? h("label", {}, "Password on that Mac", password) : null,
        here!.step === "login" ? button("Connect", () => {
          if (!password.value) { error.textContent = "Type the password of your account on that Mac."; password.focus(); return; }
          void contactAction("worker_authorize", { password: password.value });
        }, "btn primary worker-authorize") : null,
        here!.step === "login" || here!.step === "own_key" ? button("I'll set up the key myself", () => { ownKey = true; reach = null; void run("worker_check"); }, here!.step === "own_key" ? "btn primary worker-own-key" : "link worker-own-key") : null) : null,
      ...undo.map(what => button(CONTACT_UNDO[what], () => void contactAction("worker_contact_undo", { what }), "link worker-contact-undo")),
    ].filter((x) => x !== null));
    contactBox.querySelectorAll<HTMLButtonElement>("button").forEach(b => b.disabled = busy);
    password.disabled = busy;
  };
  /** Another Mac was picked or typed: the last one's step, and any password typed for it, go at once. */
  function forgetContact() {
    reach = null; reachFor = ""; ownKey = false;
    password.value = "";
    paintContact();
  }

  // One element for the whole setup, so a redraw never drops a half-typed code. The code is never
  // stored or logged; it is cleared once accepted, on cancel, and whenever the Claude step isn't shown.
  const authCode = h("input", { "aria-label": "Claude sign-in code", autocomplete: "off", placeholder: "Code from the sign-in page" }) as HTMLInputElement;
  const submitCode = () => {
    const code = authCode.value.trim();
    if (!code) { error.textContent = "Paste the code from the Claude sign-in page first."; authCode.focus(); return; }
    void run("worker_login_code", code);
  };
  /** Once agents run there: more of them, from an AI provider or already on that Mac. */
  const offer = (project: string) => {
    const go = (part: "providers" | "existing") => async () => {
      const mine = generation;
      error.textContent = "";
      const why = await addOnMac!(project, part);
      if (why && mine === generation) error.textContent = why;
    };
    return h("section", { class: "worker-more", "aria-label": `Add more agents on ${mac}` },
      h("h4", {}, `Add more agents on ${mac}`),
      h("div", { class: "worker-more-row" },
        button("Connect AI providers", go("providers"), "btn primary worker-more-providers"),
        button("Connect existing agents", go("existing"), "btn worker-more-existing")));
  };
  const paint = () => {
    paintContact();
    check.disabled = busy;
    for (const input of [host.input, folder.input, name.input, ...macs.querySelectorAll<HTMLInputElement>("input")]) input.disabled = busy || !!current;
    lookAgain.disabled = typeInstead.disabled = browse.disabled = busy || !!current;
    if (busy || current) closeBrowser();
    cancel.hidden = makingFolder || (!busy && !signing && (!current || current.phase === "running"));
    if (!current) { authCode.value = ""; return; }
    const c = current;
    const supervisor = c.provider === "claude";
    const step = c.phase === "signin" ? signinStep(c, mac, { exchanging: awaitingExchange, timedOut }) : null;
    if (!(c.phase === "signin" && c.url && supervisor)) authCode.value = "";
    const typing = document.activeElement === authCode;
    const { selectionStart: start, selectionEnd: end, selectionDirection: direction } = authCode;
    result.replaceChildren(h("div", {},
      c.demo ? h("p", { class: "note" }, "Browser preview — no Mac is contacted.") : null,
      c.tools.length ? h("p", {}, `${c.free_gb.toFixed(1)} GB available`) : null,
      h("ul", { class: "worker-tools" }, ...c.tools.map(t => h("li", {}, h("span", { class: t.ready ? "worker-ready" : "worker-missing" }, t.ready ? "Ready" : c.phase !== "missing" && t.id === YOKE_APP ? "Optional" : "Needed"), h("span", {}, t.id,
        // Setup's own copy isn't on the Mac's PATH, so say where it is rather than leave it to be looked for.
        t.ready && t.for_yoke ? h("span", { class: "worker-private", title: WORKER_FOLDER }, " · installed for Yoke") : null,
        !t.ready && c.phase !== "missing" && t.id === YOKE_APP ? h("span", { class: "worker-private" }, " · not installed; get it from yoke.is on that Mac if you want it there") : null,
        t.kept ? h("span", { class: "worker-private", title: `${WORKER_FOLDER}/bin` }, ` · ${t.kept}`) : null)))),
      // The sign-in step says what the Mac's own line would, naming the app and the Mac.
      step ? null : h("p", {}, c.detail),
      c.phase === "blocked" && c.tools.length > 0 && c.free_gb < 6 ? button("Clean old setup downloads", () => void run("worker_cleanup"), "btn danger") : null,
      unreadableHistory(c.detail) || unreadableHistory(error.textContent) ? button("Repair setup history", () => void run("worker_repair_history"), "btn") : null,
      c.cleanup_pending ? button("Retry setup", () => void run("worker_start"), "btn primary") : null,
      c.phase === "missing" ? button("Set up this Mac", () => void run("worker_install"), "btn primary") : null,
      step ? h("div", { class: "worker-signin" },
        step.stage === "start" ? null : h("div", { class: "worker-signin-head" }, h("h4", {}, step.title), macCopy),
        h("p", {}, step.say),
        noBrowser && (step.stage === "waiting" || step.stage === "paste") ? h("p", { class: "worker-error", role: "alert" }, "Yoke couldn't open your browser. Use “Open the sign-in page again”.") : null,
        step.stage === "waiting" && c.code ? h("div", { class: "worker-code-row" }, h("code", { class: "worker-code", "aria-label": "Sign-in code" }, c.code), codeCopy) : null,
        step.stage === "start" || step.stage === "timedOut" ? button(step.title, () => void run("worker_login"), step.stage === "start" ? "btn primary" : "btn") : null,
        step.stage === "timedOut" ? button("Keep checking", () => { wait(); void run("worker_status"); }, "btn primary") : null,
        // A code corrected while the first one was being exchanged stays in reach.
        ...(step.stage === "paste" || (step.stage === "exchanging" && authCode.value) ? [h("label", {}, "Code from the Claude page", authCode), button("Complete Claude sign-in", submitCode, "btn primary")] : []),
        step.stage === "waiting" || step.stage === "paste" ? reopen : null) : null,
      c.phase === "running" && c.project && addOnMac ? offer(c.project) : null,
      c.phase === "ready" ? button("Start worker agents", () => void run("worker_start"), "btn primary") : null,
      !busy && c.phase !== "running" && c.phase !== "signin" ? button("Check again", () => void run("worker_check"), "link") : null,
      c.phase === "running" || c.project || attemptedStart || c.cleanup_pending ? button("Disconnect worker", () => void run("worker_disconnect"), "btn danger") : null,
      !busy && !signing ? button("Choose another Mac", () => { fix.replaceChildren(); generation++; authCode.value = ""; signing = false; timedOut = false; awaitingExchange = false; attemptedStart = false; current = null; reach = null; ownKey = false; result.replaceChildren(); paint(); }, "link") : null,
    ));
    // Copying and reopening the sign-in page change nothing on the worker, so they never wait on it.
    result.querySelectorAll<HTMLButtonElement>("button").forEach(b => b.disabled = busy || (checking && b !== reopen && b !== codeCopy && b !== macCopy));
    if (typing && authCode.isConnected) { authCode.focus(); authCode.setSelectionRange(start, end, direction ?? undefined); }
  };
  const setupStep = (action: string, to: WorkerTarget) => call<WorkerCheck>("worker_setup", { target: to, action });
  /** After a Cancel, show how the Start it was for ended: only Start knows whether the worker runs. Another step drops it. */
  async function showStart(start: Promise<WorkerCheck>, mine: number) {
    let said = "";
    let next: WorkerCheck | null;
    try { next = await start; }
    catch (e) {
      if (mine !== generation) return;
      said = refusal(e) ?? "Start didn't finish. Check this Mac to see whether the worker is running.";
      // A swarm that couldn't be stopped is only in the status, and then Start's "stopped" isn't the whole story.
      next = await setupStep("status", target).catch(() => null);
      if (next?.cleanup_pending) said = "";
    }
    if (mine !== generation) return;
    starting = null;
    if (next) current = next;
    error.textContent = said;
    fix.replaceChildren(...fixFor(said, target.host));
    paint();
  }
  async function run(command: string, signinCode?: string) {
    if ((busy || checking) && command !== "worker_cancel") return;
    if (command !== "worker_cancel") starting = null;
    if (command === "worker_check") {
      target = { host: host.input.value.trim(), folder: folder.input.value.trim(), name: name.input.value.trim() };
      if (!target.host && host.label.hidden) { showAddress(); error.textContent = "Pick a Mac, or type its address."; return; }
      // An empty folder is ~/Projects, worked out on that Mac below.
      const problem = workerProblem({ ...target, folder: target.folder || "/" });
      if (problem) { error.textContent = problem; return; }
      mac = macLabel(target.host, picked);
      if (!target.folder) {
        const mine = ++generation;
        busy = makingFolder = true;
        error.textContent = "";
        paint();
        fix.replaceChildren();
        error.textContent = `Getting ~/Projects ready on ${mac}…`;
        try {
          // Making ~/Projects goes over SSH, which a Mac whose key isn't trusted yet refuses. One
          // whose key the person sets up themselves isn't asked again, as the main check isn't.
          if (!ownKey && !(reach && (reach.step === "ready" || reach.step === "login"))) {
            const seen = await call<WorkerContact>("worker_contact", { host: target.host });
            if (mine !== generation) return;
            reach = seen; reachFor = target.host;
            if (contactStep(seen, mac)) { busy = makingFolder = false; error.textContent = ""; paint(); return; }
          }
          const got = await call<WorkerDefaultFolder>("worker_default_folder", { host: target.host });
          if (mine !== generation) return;
          makingFolder = false;
          folder.input.value = autoFolder = target.folder = got.path;
          madeFolder.textContent = got.made ? `Yoke made ${got.path} on ${mac} for this swarm's projects.` : "";
        } catch (e) {
          if (mine !== generation) return;
          busy = makingFolder = false;
          // Not reaching the Mac is the same failure a check would have, and gets the same help.
          const revealed = !refusal(e) && !host.input.value.includes("@");
          if (!refusal(e)) showAddress();
          error.textContent = refusal(e) ?? ("Yoke couldn't reach that Mac to get ~/Projects ready. Check the connection and try again." + (revealed ? " If your account name is different on that Mac, type its address as name@address." : ""));
          fix.replaceChildren(...fixFor(refusal(e), target.host));
          paint();
          return;
        }
        busy = false;
      }
    }
    if (command !== "worker_status") timedOut = false;
    if (command !== "worker_status") noBrowser = false;
    if (command === "worker_start") attemptedStart = true;
    if (command === "worker_cancel") authCode.value = "";
    const mine = ++generation;
    // Checking for a sign-in runs every 2 s in the background: the step stays usable meanwhile.
    const quiet = command === "worker_status" && signing;
    busy = !quiet;
    checking = quiet;
    error.textContent = "";
    fix.replaceChildren();
    paint();
    if (busy) error.textContent = command === "worker_install" ? "Setting up tools on your worker Mac…" : "Checking your worker Mac…";
    const previousProvider = current?.provider;
    let succeeded = false;
    try {
      // A Mac Yoke has never reached needs its key trusted, or this Mac's key let in, first.
      // Once it answered ready it needs no step until something changes; any other answer is
      // asked again, since the Mac may have woken up or had its key changed.
      if (command === "worker_check" && !current && !ownKey && reach?.step !== "ready") {
        const got = await call<WorkerContact>("worker_contact", { host: target.host });
        if (mine !== generation) return;
        reach = got; reachFor = target.host;
        if (contactStep(got, mac)) { succeeded = true; error.textContent = ""; return; }
      }
      const answer = setupStep(command.slice(7), signinCode ? {...target, signin_code: signinCode} : target); if (command === "worker_start") starting = answer; const next = await answer; if (mine !== generation) return; current = next; if (command === "worker_disconnect") attemptedStart = false; succeeded = true; error.textContent = ""; }
    catch (e) { if (mine !== generation) return; // A failed check while waiting says so and keeps the step it was on (an accepted Claude code stays accepted).
      if (signing && command === "worker_status") timedOut = true; else awaitingExchange = false;
      signing = false;
      const revealed = command === "worker_check" && !host.input.value.includes("@");
      if (command === "worker_check") showAddress();
      if (command === "worker_start") { try { const recovered = await setupStep("status", target); if (mine !== generation) return; current = recovered; } catch { /* Keep the last confirmed facts. */ } }
      // A worker refusal is a complete sentence; the account hint belongs to the generic failure.
      fix.replaceChildren(...fixFor(refusal(e), target.host));
      error.textContent = refusal(e) ?? ("This step didn't finish. Check the connection and try again; your files were kept." + (revealed ? " If your account name is different on that Mac, type its address as name@address." : "")); }
    finally { if (mine === generation) { busy = false; checking = false; if (command === "worker_start") starting = null; paint(); } }
    if (previousProvider && current?.provider !== previousProvider) { signing = false; awaitingExchange = false; }
    // A code corrected while the Mac was answering is newer than the one accepted, so keep it.
    if (command === "worker_login_code" && succeeded && authCode.value.trim() === signinCode) authCode.value = "";
    if (command === "worker_login_code" && succeeded && current?.provider === "claude") { wait(); awaitingExchange = true; }
    if (command === "worker_login" && succeeded) { awaitingExchange = false; wait(); if (current?.url) void openSignin(current.url); }
    // A sign-in already under way when the Mac is checked is waited on the same way.
    if (succeeded && !signing && !timedOut && current?.phase === "signin" && current.url && current.provider !== "claude") wait();
    if (succeeded && current?.phase === "ready" && ["worker_status", "worker_install"].includes(command)) { signing = false; void run("worker_start"); }
    else if (signing && current?.phase === "signin" && !(current.provider === "claude" && current.url && !awaitingExchange)) setTimeout(() => {
      if (mine !== generation) return;
      if (!built?.isConnected || Date.now() >= deadline) { signing = false; timedOut = Date.now() >= deadline; paint(); return; }
      void run("worker_status");
    }, 2000);
    else if (current?.phase !== "signin") signing = false;
    paint();
    if (command === "worker_cancel" && starting) void showStart(starting, mine);
  }
  form.addEventListener("submit", e => { e.preventDefault(); void run("worker_check"); });
  built = h("section", { class: "worker-setup", "aria-label": "Set up a worker Mac" },
    h("h4", {}, "Set up a worker Mac"),
    h("p", {}, "Yoke checks your other Mac, installs the tools it needs, and starts its agents. You only sign in."),
    h("p", { class: "note" }, "Only Yoke's setup downloads are cleaned up; your files stay put."),
    form, check, cancel, error, fix, contactBox, result);
  firstLook = () => void look();
  return built;
}
