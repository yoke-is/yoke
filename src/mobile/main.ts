// Yoke for iPhone: the entry point of the phone app's page.

import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { keepingFocus } from "../dom";
import { inboxReceipt, inboxSnapshot, newInbox, swipeSettled, type InboxFilter, type InboxState } from "./inboxLogic";
import { keepInboxEditor } from "./inbox";
import { newMessageId } from "../messageIdLogic";
import {
  cancel,
  checkPermissions,
  Format,
  requestPermissions,
  scan,
} from "@tauri-apps/plugin-barcode-scanner";
import { afterFailure, failure, type Account } from "./accountLogic";
import { createChat } from "./chat";
import { createDemo } from "./demo";
import { shellView, stopBar, stopButtons, type ShellState } from "./shell";
import { nextStep, type MessageLink } from "./openLogic";
import { scanAndPair, type PairedView } from "./pairingLogic";
import { followLink } from "./linkLogic";
import { createPushRegistration } from "./pushLogic";
import { followControl, inboxFor, type Mirror } from "./controlLogic";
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
  inbox: newInbox(),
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
const inboxDrafts = new Map<string, string>();
const inboxStates = new Map<string, InboxState>();
const inboxViews = new Map<string, string>();
let renewing = false;
function inboxViewId(item: string): string {
  if (!inboxViews.has(item)) inboxViews.set(item, newMessageId());
  return inboxViews.get(item)!;
}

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
  queueMicrotask(markInboxSeen);
  state.inboxPending = [...inboxStates.values()];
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
  const next = shellView(state, { go, open, scan: startScan, cancelScan, unpair, signIn, signOut, stop,
    openItem, closeItem, draft: (text) => {
      state.inbox!.draft = text;
      if (state.inbox!.selected) inboxDrafts.set(state.inbox!.selected.id, text);
    }, inboxAction, rowAction, withdrawInbox, filterInbox, openChat, demo: openDemo }, usage.parts());
  const current = root.querySelector(".phone");
  // The demo's page has tabs too, but is its own page: none of it is kept.
  if (!current?.querySelector(".tabs") || current.classList.contains("demo") || !next.classList.contains("phone")) root.replaceChildren(next);
  else keepShell(current, next);
  // A new page starts at its top; the same one, drawn again as news comes in, stays where it was.
  const page = root.querySelector(".phone-page");
  if (page && drawn !== state.tab) page.scrollTop = 0;
  drawn = state.tab;
  if (!state.scanning) usage.shown(state.tab);
  names.see(atProjects());
}

function keepShell(current: Element, next: HTMLElement) {
  // Keep the scrolling element mounted while its content or the header updates.
  // An unchanged page keeps its fields too, so a room update cannot dismiss the keyboard.
  keepingFocus(() => {
    for (const selector of [".phone-head", ".tabs"]) {
      const old = current.querySelector(selector)!, updated = next.querySelector(selector)!;
      if (old.outerHTML !== updated.outerHTML) old.replaceWith(updated);
    }
    // Usage's note is one live element that `next` took, over every tab's page until it is answered.
    const note = next.querySelector(":scope > .usage-note");
    current.querySelector(":scope > .usage-note")?.remove();
    if (note) current.querySelector(".phone-head")!.after(note);
    const page = current.querySelector(".phone-page")!;
    const nextPage = next.querySelector(".phone-page")!;
    if (!keepInboxEditor(page, nextPage) && page.innerHTML !== nextPage.innerHTML) page.replaceChildren(...nextPage.childNodes);
  });
}

function openItem(id: string) {
  const cached = inboxStates.get(id);
  const selected = inboxFor(state.account, state.control)?.find((i) => i.id === id) ?? cached?.selected;
  if (!selected) return;
  state.inbox = cached ?? { ...newInbox(), selected, draft: inboxDrafts.get(id) ?? "" };
  inboxStates.set(id, state.inbox);
  render();
  document.querySelector(".phone-page")!.scrollTop = 0;
  if (cached?.busy) return;
  void inboxAction("open");
}

function closeItem() {
  const s = state.inbox!, item = s.selected;
  if (item && !s.busy) {
    if (item.actions.some((a) => a.id === "close")) void invoke("inbox_action", { item: item.id, revision: item.revision, action: "close", view: inboxViewId(item.id), text: null }).catch(() => {});
    inboxStates.delete(item.id); inboxViews.delete(item.id);
  }
  state.inbox = newInbox(); render(); document.querySelector(".phone-page")!.scrollTop = 0;
}

/** An answer from the list. It names no view: the item was never opened here. */
function rowAction(id: string, actionId: string) {
  const item = inboxFor(state.account, state.control)?.find((i) => i.id === id);
  const s = inboxStates.get(id) ?? { ...newInbox(), draft: inboxDrafts.get(id) ?? "" };
  if (!item || s.busy) return;
  s.selected = item;
  inboxStates.set(id, s);
  void inboxAction(actionId, s, null);
}

function filterInbox(filter: InboxFilter) {
  state.inboxFilter = filter;
  render();
  document.querySelector(".phone-page")!.scrollTop = 0;
}

/** Go to the message an item came from, as a message link does. The item stays open in the Inbox. */
function openChat(project: string, message: string) {
  stopRenewingView();
  toOpen = { project, message };
  missed = false;
  openProject = null;
  state.tab = "projects";
  render();
}

async function inboxAction(actionId: string, s = state.inbox!, view = s.selected && inboxViewId(s.selected.id)) {
  const item = s.selected;
  if (actionId === "read" && item?.actions.some((a) => a.id === "open")) actionId = "open";
  const action = item?.actions.find((a) => a.id === actionId) ?? (actionId === "open" ? { id: "open", label: "Open", text: false } : undefined);
  if (s.busy || state.pending || !item || !action || (action.text && !s.draft.trim()) || !canStop(state.link) || !inboxFor(state.account, state.control)) return;
  s.busy = true;
  s.done = false;
  s.swiped = view === null && action.id === "seen";
  s.sentDraft = action.text ? s.draft : null;
  s.reading = action.id === "read" || action.id === "open";
  if (!s.reading) s.actionNotice = "";
  s.notice = "Queuing on this phone…";
  render();
  try {
    const id = await invoke<string>("inbox_action", {
      item: item.id, revision: item.revision, action: action.id, text: action.text ? s.draft : null, view,
    });
    if (inboxStates.get(item.id) !== s) return;
    s.command = id;
    takeInboxReceipt(id, { state: "queued" });
    refreshInbox();
  } catch (e) {
    if (inboxStates.get(item.id) !== s) return;
    s.busy = false;
    s.notice = typeof e === "string" ? e : `The action couldn't be queued.${s.sentDraft === null ? "" : " Your comment is still here."}`;
    if (!s.reading) s.actionNotice = s.notice;
  }
  render();
}

function refreshInbox() {
  for (const s of inboxStates.values()) {
    const id = s.command ?? s.confirmedCommand;
    if (!id || !s.busy) continue;
    void invoke<CommandState | null>("command_state", { id }).then((r) => {
      if (s.selected && inboxStates.get(s.selected.id) === s) { takeInboxReceipt(id, r); render(); }
    }, () => {});
  }
}

// The native heartbeat carries this recent visible view without a command receipt.
setInterval(() => {
  const s = state.inbox!, item = s.selected;
  if (renewing || state.tab !== "waiting" || document.visibilityState !== "visible" || state.pending || !item || state.link.kind !== "connected" || !inboxFor(state.account, state.control)) return;
  renewing = true;
  void invoke("inbox_action", { item: item.id, revision: item.revision, action: "keep", view: inboxViewId(item.id), text: null })
    .catch(() => {}).finally(() => { renewing = false; });
}, 20_000);

function stopRenewingView() {
  const item = state.inbox!.selected;
  if (item) void invoke("inbox_action", { item: item.id, revision: item.revision, action: "keep", view: null, text: null }).catch(() => {});
}
function reopenVisibleInbox() {
  if (state.tab === "waiting" && document.visibilityState === "visible" && state.link.kind === "connected" && !state.pending && !state.inbox!.busy && state.inbox!.selected) void inboxAction("open");
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") reopenVisibleInbox(); else stopRenewingView(); });

function takeInboxReceipt(id: string, result: CommandState | null) {
  for (const s of inboxStates.values()) inboxReceipt(s, id, result);
  adoptInboxSnapshot();
}

function adoptInboxSnapshot() {
  const items = inboxFor(state.account, state.control);
  const recover = () => {
    if (!items) return;
    const current = state.inbox!, next = items.find((i) => i.id === current.selected?.id);
    const lost = current.selected && (next?.views ? !next.views.includes(inboxViewId(current.selected.id)) : !next && current.selected.reopenable === true && current.selected.views !== undefined);
    if (lost && current.opened && !current.busy && state.tab === "waiting" && document.visibilityState === "visible" && state.link.kind === "connected" && !state.pending) void inboxAction("open");
  };
  recover();
  for (const [id, s] of inboxStates) {
    if (s !== state.inbox && swipeSettled(s, items)) {
      inboxStates.delete(id);
      continue;
    }
    if (!inboxSnapshot(s, items, state.control?.inbox_receipts) || !s.selected) continue;
    if (s.sentDraft !== null) inboxDrafts.delete(s.selected.id);
  }
  recover();
}

/** Mark only the revision actually drawn, after its detail has opened successfully. */
function markInboxSeen() {
  const s = state.inbox!, item = s.selected;
  if (state.tab !== "waiting" || document.visibilityState !== "visible" || state.link.kind !== "connected" || state.pending || s.busy || !s.opened || !item || s.seen === item.revision || !item.actions.some((a) => a.id === "seen") || !inboxFor(state.account, state.control)) return;
  s.seen = item.revision;
  void invoke("inbox_action", { item: item.id, revision: item.revision, action: "seen", view: inboxViewId(item.id), text: null }).catch(() => {});
}

async function withdrawInbox(row?: string) {
  const s = row === undefined ? state.inbox! : inboxStates.get(row);
  const item = s?.selected, id = s?.command;
  if (!s || !item || !id || !s.busy || s.phase !== "queued") return;
  const withdrawn = await invoke<boolean>("withdraw_command", { id }).catch(() => false);
  if (inboxStates.get(item.id) !== s || s.command !== id) return;
  if (withdrawn) {
    s.busy = false; s.command = null; s.phase = null;
    s.notice = s.sentDraft === null ? "Not sent." : "Not sent. Your comment is still here.";
    // An open taken back is no answer: nothing about it stays once the item does open. A row says nothing
    // of it, and a notice left unseen there would hold the row after its item is gone.
    if (!s.reading) s.actionNotice = s.notice;
    else if (row !== undefined) s.notice = s.actionNotice;
  }
  else refreshInbox();
  render();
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
  send: (project, text) => invoke<string>("send_message", { project, text }),
  fetch: (project, message) => invoke<string>("read_message", { project, message }),
  drop: (id) => void invoke("drop_read", { id }).catch(() => {}),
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
  if (tab !== "waiting") {
    stopRenewingView();
    // What was answered here has said so; the next look at the list starts without it.
    for (const [id, s] of inboxStates) if (s.done && !s.busy && !s.swiped && s !== state.inbox) inboxStates.delete(id);
  }
  // A link that waits for a pairing or a sign-in sends them to Settings, so it goes on waiting.
  if (missed) {
    toOpen = null;
    state.opening = null;
  }
  if (tab !== "projects") names.leave();
  state.tab = tab;
  render();
  document.querySelector(".phone-page")!.scrollTop = 0;
  if (tab === "waiting") reopenVisibleInbox();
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
    state.inbox = newInbox();
    inboxDrafts.clear(); inboxStates.clear(); inboxViews.clear(); renewing = false;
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
    state.account = await invoke<Account>(cmd);
    state.inbox = newInbox();
    inboxDrafts.clear(); inboxStates.clear(); inboxViews.clear(); renewing = false;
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
  takeInboxReceipt(e.payload.id, e.payload.state);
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
    const connected = state.link.kind === "connected";
    state.link = l;
    if (!canStop(l)) { state.inbox = newInbox(); inboxDrafts.clear(); inboxStates.clear(); inboxViews.clear(); renewing = false; }
    state.stop = afterLink(state.stop, l);
    void notifications.update(l);
    render();
    refreshStop();
    refreshInbox();
    if (!connected && l.kind === "connected") reopenVisibleInbox();
    chat.refresh();
  },
}).catch(() => {});
// What the Mac has said: the core keeps all of it, so a late page misses nothing.
followControl({
  listen: (on) => listen<Mirror>("control", (e) => on(e.payload)),
  read: () => invoke<Mirror>("control_state"),
  apply: (m) => {
    state.control = m;
    adoptInboxSnapshot();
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
  refreshInbox();
  chat.refresh();
  usage.opened();
});
// The keyboard covers the page: leave the visible height to the phone and keep its editor in sight.
const seen = window.visualViewport;
seen?.addEventListener("resize", () => {
  const covered = window.innerHeight - seen.height > 100;
  document.documentElement.classList.toggle("keyboard", covered);
  if (covered) document.documentElement.style.setProperty("--seen", `${seen.height}px`);
  else document.documentElement.style.removeProperty("--seen");
  // iOS scrolls the page to the text box itself, which would push the header off the top.
  window.scrollTo(0, 0);
  if (covered && document.activeElement?.closest(".inbox-detail")) {
    document.activeElement.closest(".inbox-detail")?.querySelector(".inbox-send")?.scrollIntoView({ block: "nearest" });
  }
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
