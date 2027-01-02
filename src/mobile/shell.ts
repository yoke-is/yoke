// The phone app's frame: a title, where it is connected to, the current tab's page, and the tab bar.

import { button, h } from "../dom";
import { accountView, type Account, type Pending } from "./accountLogic";
import { inboxFor, projectLine, type Mirror } from "./controlLogic";
import type { PhoneInboxItem } from "../phoneInboxLogic";
import { inboxHead, inboxView, type InboxActions, type InboxList } from "./inbox";
import { inboxCount, newInbox, pendingInbox, type InboxFilter, type InboxState } from "./inboxLogic";
import { emptyState, linkLine, PAIR_HINT, TABS, type Link, type Tab } from "./shellLogic";
import { stopView, type Stop, type StopAction } from "./stopLogic";

export interface ShellState {
  inbox?: InboxState;
  inboxPending?: InboxState[];
  /** What the Inbox is narrowed to. */
  inboxFilter?: InboxFilter;
  tab: Tab;
  link: Link;
  version: string | null;
  /** The camera is up behind the page, looking for the Mac's code. */
  scanning: boolean;
  /** Why the last pairing didn't happen. */
  pairError: string | null;
  /** Who is signed in; null until the app has read it. */
  account: Account | null;
  /** A sign-in or sign-out under way. */
  pending: Pending;
  /** Why the last sign-in or sign-out didn't happen. */
  accountError: string | null;
  /** The phone's Stop for the paired Mac. */
  stop: Stop;
  /** What the Mac has said; null until the app core has been read. */
  control: Mirror | null;
  /** Where a tapped message link is, while its message can't show. */
  opening: string | null;
}

export interface ShellActions extends InboxActions {
  go(tab: Tab): void;
  /** Open a project's chat. */
  open(project: string): void;
  scan(): void;
  cancelScan(): void;
  unpair(): void;
  signIn(): void;
  signOut(): void;
  /** Stop: `ask` opens the question, `send` sends it, `cancel` closes it, `withdraw` takes a queued one back. */
  stop(does: StopAction): void;
  /** Open the demo: sample projects, for a phone with no Mac yet. */
  demo(): void;
}

/** Anonymous usage's own parts: the note over every tab's page, and its section at the end of Settings. */
export interface UsageParts {
  note?: HTMLElement | null;
  section?: HTMLElement | null;
}

export function shellView(s: ShellState, act: ShellActions, usage: UsageParts = {}): HTMLElement {
  if (s.scanning) return scanView(act);
  const title = TABS.find((t) => t.id === s.tab)!.label;
  const items = pendingInbox(inboxFor(s.account, s.control), s.inboxPending ?? []);
  const count = reaches(s.link) ? inboxCount(items, s.inboxPending) : 0;
  const open = openItem(s, items);
  const head = open && items ? inboxHead(items, open, act) : null;
  return h(
    "div",
    { class: "phone" },
    h(
      "header",
      { class: head ? "phone-head chat-head" : "phone-head" },
      h("div", { class: "head-row" }, head?.back ?? null, h("h1", {}, head?.title ?? title), ...stopButtons(s, act, "ask")),
      head ? h("p", { class: "inbox-where" }, head.where) : null,
      // An open item leaves this line out only while the Mac is there to answer.
      head && s.link.kind === "connected" ? null : h("p", { class: `link ${s.link.kind}` }, linkLine(s.link)),
      stopBar(s, act),
      s.opening ? h("p", { class: "opening", role: "status" }, s.opening) : null,
    ),
    usage.note ?? null,
    h("main", { class: "phone-page" }, page(s, act), s.tab === "settings" ? (usage.section ?? null) : null, demoOffer(s, act)),
    h(
      "nav",
      { class: "tabs", "aria-label": "Tabs" },
      ...TABS.map((t) => {
        const badge = t.id === "waiting" && count ? [" ", h("span", { class: "tab-count" }, String(count))] : [];
        const b = button([t.label, ...badge], () => act.go(t.id), t.id === s.tab ? "tab on" : "tab");
        if (t.id === s.tab) b.setAttribute("aria-current", "page");
        return b;
      }),
    ),
  );
}

/** The header's own Stop button (`ask`), or the question's buttons for the bar under it. */
export function stopButtons(s: Pick<ShellState, "stop" | "link">, act: Pick<ShellActions, "stop">, where: "ask" | "bar"): HTMLElement[] {
  const v = stopView(s.stop, s.link);
  if (!v) return [];
  return v.actions
    .filter((a) => (a.does === "ask") === (where === "ask"))
    .map((a) => button(a.label, () => act.stop(a.does), a.does === "send" || a.does === "ask" ? "stop-button" : "stop-cancel"));
}

export function stopBar(s: Pick<ShellState, "stop" | "link">, act: Pick<ShellActions, "stop">): HTMLElement | null {
  const v = stopView(s.stop, s.link);
  if (!v?.line) return null;
  return h(
    "div",
    { class: v.danger ? "stop-bar danger" : "stop-bar", role: "status" },
    h("p", {}, v.line),
    ...stopButtons(s, act, "bar"),
  );
}

/** Under "Pair with your Mac": a way to look around without one. */
function demoOffer(s: ShellState, act: ShellActions): HTMLElement | null {
  if (s.link.kind !== "unpaired" || s.tab === "settings") return null;
  return h("div", { class: "demo-offer" }, button("Try a demo", act.demo, "demo-open"));
}

/** Over the camera: the page is see-through but for a hint and Cancel. */
function scanView(act: ShellActions): HTMLElement {
  return h(
    "div",
    { class: "scan" },
    h("p", { class: "scan-hint" }, "Point the camera at the code on your Mac."),
    h("div", { class: "scan-frame", "aria-hidden": "true" }),
    button("Cancel", act.cancelScan, "scan-cancel"),
  );
}

/** The Mac is there, or this phone is on its way back to it: what it last had still shows. */
const reaches = (l: Link) => l.kind === "connected" || l.kind === "connecting" || l.kind === "away" || l.kind === "offline";

/** The Inbox item on screen, if one is. */
function openItem(s: ShellState, items: readonly PhoneInboxItem[] | null): PhoneInboxItem | null {
  return s.tab === "waiting" && items && reaches(s.link) ? s.inbox?.selected ?? null : null;
}

function page(s: ShellState, act: ShellActions): HTMLElement {
  if (s.tab === "waiting" && reaches(s.link) && s.account?.kind !== "signed_in") {
    return h("section", { class: "empty" }, h("h2", {}, !s.account ? "Checking your account…" : "Check your sign-in"),
      h("p", {}, "In Settings, log in as the person who paired this phone to see their Inbox."));
  }
  const items = pendingInbox(inboxFor(s.account, s.control), s.inboxPending ?? []);
  if (s.tab === "waiting" && s.account?.kind === "signed_in" && s.control?.inbox_owner && s.control.inbox_owner !== s.account.person.sub) {
    return h("section", { class: "empty" }, h("h2", {}, "Signed in as someone else"),
      h("p", {}, "In Settings, log in as the person who paired this phone to see their Inbox."));
  }
  const list: InboxList = { filter: s.inboxFilter, states: s.inboxPending, projects: s.control?.projects?.map((p) => p.id) };
  if (openItem(s, items)) return inboxView(items!, s.inbox!, act, list);
  const empty = emptyState(s.tab, s.link, s.control ? { ...s.control, inbox: items } : null);
  const unpaired = s.link.kind === "unpaired";
  if (empty) {
    return h("section", { class: "empty" }, h("h2", {}, empty.title), h("p", {}, empty.body), ...(unpaired ? scanAction(s, act) : []));
  }
  if (s.tab === "projects") {
    return h(
      "ul",
      { class: "rows", "aria-label": "Projects" },
      ...(s.control?.projects ?? []).map((p) => {
        const l = projectLine(p);
        const row = [h("span", { class: "row-title" }, l.name), h("span", { class: "row-detail" }, l.detail)];
        return h("li", { "data-project": p.id }, button(row, () => act.open(p.id), "row-open"));
      }),
    );
  }
  if (s.tab === "waiting") {
    return inboxView(items ?? [], s.inbox ?? newInbox(), act, list);
  }
  return h(
    "section",
    { class: "settings" },
    h("h2", {}, "Your Mac"),
    h("p", {}, linkLine(s.link)),
    unpaired ? h("p", { class: "hint" }, PAIR_HINT) : null,
    ...(unpaired ? scanAction(s, act) : [pairErrorLine(s), button("Unpair", act.unpair, "action danger")]),
    ...accountSection(s, act),
    h("h2", {}, "This phone"),
    s.version ? h("p", { class: "version" }, `Yoke ${s.version}`) : null,
  );
}

function pairErrorLine(s: ShellState): HTMLElement | null {
  return s.pairError ? h("p", { class: "error", role: "alert" }, s.pairError) : null;
}

/** The scanner's button, under why the last scan didn't pair. */
function scanAction(s: ShellState, act: ShellActions): (HTMLElement | null)[] {
  return [pairErrorLine(s), button("Scan the code", act.scan, "action")];
}

function accountSection(s: ShellState, act: ShellActions): (HTMLElement | null)[] {
  const v = accountView(s.account, s.pending);
  let action: HTMLElement | null = null;
  if (v.action) {
    const b = button(v.action.label, v.action.does === "sign_in" ? act.signIn : act.signOut, "action");
    (b as HTMLButtonElement).disabled = v.action.busy;
    action = b;
  }
  return [
    h("h2", {}, "Your account"),
    ...v.lines.map((line) => h("p", { class: "account" }, line)),
    s.accountError ? h("p", { class: "error", role: "alert" }, s.accountError) : null,
    action,
  ];
}
