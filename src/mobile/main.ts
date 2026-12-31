// Yoke for iPhone: the entry point of the phone app's page.

import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  cancel,
  checkPermissions,
  Format,
  requestPermissions,
  scan,
} from "@tauri-apps/plugin-barcode-scanner";
import { afterFailure, failure, isSomeoneElse, type Account } from "./accountLogic";
import { createChat } from "./chat";
import { clipName, phoneClips } from "./clip";
import { createDemo } from "./demo";
import { shellView, stopBar, stopButtons, type ShellState } from "./shell";
import { nextStep, type MessageLink } from "./openLogic";
import { scanAndPair, type PairedView } from "./pairingLogic";
import { followLink } from "./linkLogic";
import { createPushRegistration } from "./pushLogic";
import { followControl, type Mirror } from "./controlLogic";
import { afterLink, afterState, afterWait, canStop, REPORT_WAIT_MS, type CommandState, type Stop, type StopAction } from "./stopLogic";
import { createNameAsk } from "./nameAsk";
import { emptyState, type Link, type Tab } from "./shellLogic";
import { createUsage, type UsageRecord, type UsageView } from "./usage";
import { phoneVoice } from "./voice";
import "../theme.css";
import "./mobile.css";

/** A pairing step is under way: a second tap waits for it. */
let busy = false;
const notifications = createPushRegistration(() => invoke("register_push"));

const state: ShellState = {
  tab: "projects",
  link: { kind: "unpaired" },
  version: null,
  scanning: false,
  pairError: null,
  account: null,
  pending: null,
  accountError: null,
  stop: { kind: "idle" },
  control: null,
  opening: null,
};
/** Bumped by each sign-in and sign-out, so the launch read can't overwrite what they found. */
let accountTurn = 0;
/** The demo, while it is open. */
let demo: HTMLElement | null = null;

const names = createNameAsk({
  needed: () => invoke<string | null>("name_needed"),
  save: (account, name) => invoke<string>("save_name", { account, name }),
  kept: (account, name) => {
    if (state.account?.kind !== "signed_in" || state.account.person.sub !== account) return;
    state.account = { kind: "signed_in", person: { ...state.account.person, name } };
    render();
  },
});

const usage = createUsage({
  view: () => invoke<UsageView>("usage_view"),
  noted: (seconds) => invoke<boolean>("usage_noted", { seconds }),
  set: (on) => invoke("usage_set", { on }),
  opened: (signedIn) => invoke("usage_opened", { signedIn }),
  count: (feature) => invoke("usage_count", { feature }),
  sent: () => invoke<UsageRecord>("usage_sent"),
  signedIn: () => (state.account && state.account.kind !== "unknown" ? state.account.kind === "signed_in" : null),
  covered: () => state.pending !== null,
  away: () => demo !== null,
  render: () => render(),
});
/** The tab the page was last drawn for. */
let drawn: Tab | null = null;
/** The demo was opened, and the app's own page hasn't been drawn since. */
let inDemo = false;

/** Who is signed in with their projects on screen; null while that isn't so. */
function atProjects(): string | null {
  if (state.tab !== "projects" || state.pending || state.scanning || state.account?.kind !== "signed_in") return null;
  return emptyState("projects", state.link, state.control) ? null : state.account.person.sub;
}

/** The message link the app was opened with, until its chat is open or the person goes elsewhere. */
let toOpen: MessageLink | null = null;
/** It said the Mac doesn't have the project: the link lasts only while that shows. */
let missed = false;

/** Take a tapped message link as far as the phone can now. */
function follow() {
  if (!toOpen || state.scanning) return;
  const step = nextStep(toOpen, state.link, state.control);
  state.opening = step.kind === "open" ? null : step.line;
  if (step.kind === "missing") missed = true;
  // A project the Mac doesn't list yet can still be in its next list.
  if (step.kind !== "open") return;
  const { project, message } = toOpen;
  toOpen = null;
  openProject = project;
  reveal = message;
}
/** The message to show once its chat is drawn. */
let reveal: string | null = null;

function takeMessageLink() {
  invoke<MessageLink | null>("take_message_link").then(
    (to) => {
      if (!to) return;
      toOpen = to;
      missed = false;
      openProject = null;
      // The demo would cover what the link opens, or what it waits for.
      if (demo) return leaveDemo();
      state.tab = "projects";
      render();
    },
    () => {},
  );
}

function render() {
  // The demo is for a phone with no Mac: one that turns out to be paired shows its own projects.
  // A scan takes its place too: the camera shows through the page, with Cancel on it.
  if (state.link.kind !== "unpaired" || state.scanning) demo = null;
  if (demo) return;
  follow();
  document.documentElement.classList.toggle("scanning", state.scanning);
  // However the demo ended, the person is now in the app itself.
  if (inDemo) usage.opened();
  inDemo = false;
  const root = document.getElementById("app")!;
  const project = state.control?.projects?.find((p) => p.id === openProject);
  // Gone from the Mac, or the phone no longer reaches it as its owner: back to the list, which says why.
  if (!project || !canStop(state.link)) openProject = null;
  if (project && openProject && !state.scanning) {
    chat.update({
      project,
      events: state.control?.threads[project.id] ?? [],
      link: state.link,
      stop: { button: stopButtons(state, { stop }, "ask"), bar: stopBar(state, { stop }) },
    });
    // Put on the page once: taking it off and back would close the keyboard.
    if (root.firstElementChild !== chat.el) {
      root.replaceChildren(chat.el);
      chat.shown();
    }
    if (reveal) chat.reveal(reveal);
    reveal = null;
    // The name question would cover the chat and take its keyboard: it waits for the list.
    names.see(null);
    return;
  }
  if (root.firstElementChild === chat.el) chat.left();
  const scrolled = drawn === state.tab ? (root.querySelector(".phone-page")?.scrollTop ?? 0) : 0;
  root.replaceChildren(shellView(state, { go, open, scan: startScan, cancelScan, unpair, signIn, signOut, stop, demo: openDemo }, usage.parts()));
  // A new page starts at its top: Settings is longer than the screen, and is drawn again as news comes in.
  const page = root.querySelector(".phone-page");
  if (page && scrolled) page.scrollTop = scrolled;
  drawn = state.tab;
  if (!state.scanning) usage.shown(state.tab);
  names.see(atProjects());
}

/** On the page once: the demo redraws itself until the person leaves it. */
function openDemo() {
  demo = createDemo(leaveDemo);
  document.getElementById("app")!.replaceChildren(demo);
  inDemo = true;
}

function leaveDemo() {
  demo = null;
  state.tab = "projects";
  render();
  // What coming back to the app does, which the demo held off.
  invoke("link_wake").catch(() => {});
}

/** The project whose chat is open. */
let openProject: string | null = null;
const chat = createChat({
  send: (project, text, clip) =>
    clip
      ? invoke<string>("send_clip", { project, text, file: clip.file, name: clipName(new Date()) })
      : invoke<string>("send_message", { project, text }),
  clips: phoneClips,
  withdraw: (id) => invoke<boolean>("withdraw_command", { id }),
  read: (id) => invoke<CommandState | null>("command_state", { id }),
  voice: phoneVoice,
  voiceUsed: () => usage.voiceUsed(),
  back: () => {
    openProject = null;
    render();
  },
});

function open(project: string) {
  toOpen = null;
  state.opening = null;
  openProject = project;
  render();
}

function go(tab: Tab) {
  // A link that waits for a pairing or a sign-in sends them to Settings, so it goes on waiting.
  if (missed) {
    toOpen = null;
    state.opening = null;
  }
  if (tab !== "projects") names.leave();
  state.tab = tab;
  render();
}

async function startScan() {
  if (busy) return;
  busy = true;
  state.pairError = null;
  try {
    await pairByScanning();
  } finally {
    busy = false;
    render();
  }
}

async function pairByScanning() {
  const r = await scanAndPair({
    checkPermissions,
    requestPermissions,
    scan: async () => {
      state.scanning = true;
      render();
      try {
        return (await scan({ windowed: true, formats: [Format.QRCode] })).content;
      } finally {
        state.scanning = false;
        render();
      }
    },
    pair: (link) => invoke<PairedView>("pair", { link }),
  });
  if (r.kind === "paired" && state.link.kind === "unpaired") {
    state.link = { kind: "connecting", mac: r.mac ?? "your Mac" };
  }
  if (r.kind === "error") state.pairError = r.message;
}

function cancelScan() {
  cancel().catch(() => {});
}

async function unpair() {
  if (busy) return;
  busy = true;
  try {
    await invoke("unpair");
    state.link = { kind: "unpaired" };
    void notifications.update(state.link);
    state.pairError = null;
    // The core drops a stop queued for the Mac this phone just left.
    state.stop = { kind: "idle" };
    chat.forget();
  } catch (e) {
    state.pairError = typeof e === "string" ? e : "The pairing couldn't be forgotten. Try again.";
  } finally {
    busy = false;
    render();
  }
}

async function accountCall(cmd: "sign_in" | "sign_out", fallback: string) {
  if (state.pending) return;
  accountTurn++;
  names.forget();
  state.pending = cmd;
  state.accountError = null;
  render();
  try {
    const before = state.account?.kind === "signed_in" ? state.account.person.sub : null;
    state.account = await invoke<Account>(cmd);
    if (isSomeoneElse(before, cmd, state.account)) chat.forgetVideos();
    notifications.reset();
  } catch (e) {
    Object.assign(state, afterFailure(state.account, failure(e, fallback)));
  } finally {
    state.pending = null;
  }
  render();
}

const signIn = () => accountCall("sign_in", "Sign-in didn't finish. Try again.");
const signOut = () => accountCall("sign_out", "Sign-out didn't finish. Try again.");

async function stop(does: StopAction) {
  if (does === "ask" || does === "cancel") {
    state.stop = { kind: does === "ask" ? "confirm" : "idle" };
    return render();
  }
  if (does === "withdraw") {
    if (state.stop.kind !== "sent") return;
    const id = state.stop.id;
    // False: it left the phone meanwhile, and the refresh says so.
    if (await invoke<boolean>("withdraw_command", { id }).catch(() => false)) state.stop = { kind: "idle" };
    render();
    return refreshStop();
  }
  if (state.stop.kind !== "confirm") return;
  state.stop = { kind: "sending" };
  render();
  try {
    state.stop = { kind: "sent", id: await invoke<string>("stop_mac"), phase: "queued" };
  } catch (e) {
    state.stop = { kind: "error", message: typeof e === "string" ? e : "The stop couldn't be sent. Try again." };
  }
  render();
  // The Mac may have answered before the id came back.
  refreshStop();
}

/** Read where the stop on its way is: events can be missed while the page sleeps. */
function refreshStop() {
  if (state.stop.kind !== "sent" && state.stop.kind !== "received") return;
  const id = state.stop.id;
  invoke<CommandState | null>("command_state", { id }).then(
    (c) => {
      moveStop(afterState(state.stop, id, c));
      render();
    },
    () => {},
  );
}

/** Takes the stop's next state; once the Mac acks, its report has a while to arrive. */
function moveStop(next: Stop) {
  const was = state.stop;
  state.stop = next;
  if (next.kind === "received" && !(was.kind === "received" && was.id === next.id)) {
    setTimeout(() => {
      state.stop = afterWait(state.stop, next.id);
      render();
    }, REPORT_WAIT_MS);
  }
}

listen<{ id: string; state: CommandState }>("control-command", (e) => {
  moveStop(afterState(state.stop, e.payload.id, e.payload.state));
  chat.command(e.payload.id, e.payload.state);
  render();
}).catch(() => {});

render();
// Listen before taking the link that launched the app, so one tapped meanwhile is heard too.
listen("message-link", takeMessageLink).catch(() => {}).then(takeMessageLink);
// Outside the app (the mock page in a browser) there is no version or pairing to read.
getVersion().then(
  (v) => {
    state.version = v;
    render();
  },
  () => {},
);
// The app core says where the link stands, now and whenever it changes.
followLink({
  listen: (on) => listen<Link>("link", (e) => on(e.payload)),
  read: () => invoke<Link | null>("link_state"),
  apply: (l) => {
    state.link = l;
    state.stop = afterLink(state.stop, l);
    if (l.kind === "mismatch") chat.forgetVideos();
    void notifications.update(l);
    render();
    refreshStop();
    chat.refresh();
  },
}).catch(() => {});
// What the Mac has said: the core keeps all of it, so a late page misses nothing.
followControl({
  listen: (on) => listen<Mirror>("control", (e) => on(e.payload)),
  read: () => invoke<Mirror>("control_state"),
  apply: (m) => {
    state.control = m;
    render();
  },
}).catch(() => {});
// iOS drops the connection in the background: coming back connects again and catches up.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return chat.quiet();
  if (demo) return;
  notifications.reset();
  invoke("link_wake").catch(() => {});
  refreshStop();
  chat.refresh();
  usage.opened();
});
// The keyboard covers the page: the chat takes the height left above it, so its text box stays in sight.
const seen = window.visualViewport;
seen?.addEventListener("resize", () => {
  const covered = window.innerHeight - seen.height > 100;
  document.documentElement.classList.toggle("keyboard", covered);
  if (covered) document.documentElement.style.setProperty("--seen", `${seen.height}px`);
  else document.documentElement.style.removeProperty("--seen");
  // iOS scrolls the page to the text box itself, which would push the header off the top.
  window.scrollTo(0, 0);
});
const launchTurn = accountTurn;
invoke<Account>("account_state").then(
  (a) => {
    if (accountTurn !== launchTurn) return;
    state.account = a;
    render();
  },
  (e) => {
    if (accountTurn !== launchTurn) return;
    state.account = { kind: "unknown", error: failure(e, "Yoke couldn't check your sign-in.") };
    render();
  },
).finally(() => usage.opened());
void usage.start();
