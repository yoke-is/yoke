// @vitest-environment happy-dom
// The whole window on a Mac that hosts a project and is invited to someone else's, with only
// the Tauri bridge faked: opening the invite, joining, working in both projects, leaving.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { GuestView } from "./app";
import { SOON_BATCH } from "./renderSoon";
import type { ChatEvent } from "./thread";
import type { TextBox } from "./voice/textBox";

/** vi.waitFor with room for a loaded Mac: its 1 s default gave up under heavy load while the
 *  window was still switching projects. */
const waitFor = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 5000 });
/** Each test chains several waits, so it gets room for many slow ones: a check that never
 *  passes then fails with its own assertion, not with the test's timeout. */
const TESTS = { timeout: 30_000 };
const invoke = vi.hoisted(() => vi.fn());
const listeners = vi.hoisted(() => new Map<string, (e: { payload: unknown }) => void>());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async (event: string, on: (e: { payload: unknown }) => void) => (listeners.set(event, on), () => listeners.delete(event))) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));

const ROOM = "0123456789abcdef0123456789abcdef";
const LINK = `yoke://join/${ROOM}#k=key&i=secret`;
const OTHER_LINK = "yoke://join/fedcba9876543210fedcba9876543210#k=key&i=secret";
const own = { id: "own", name: "Harbor", folder: "/Users/me/harbor", kitchen: { host: "local", name: "harbor" }, chief: "" };
const shared = { id: ROOM, name: "Rocket", folder: "", kitchen: { host: "the owner's Mac", name: "kitchen" }, chief: "" };
const room: GuestView = { room: ROOM, member: "user_ana", name: "Ana Lee", connected: true, host_online: true, admitted: true, access: "owner", removed: false, problem: null, omitted_beads: 0, outbox: [], host: { name: "Lena Ortiz" } };
const OTHER = "fedcba9876543210fedcba9876543210";
const other = { ...shared, id: OTHER, name: "Comet" };
const otherRoom: GuestView = { ...room, room: OTHER, access: "collaborator", host: { name: "Omar Diaz" } };
const ana = { id: "user_ana", name: "Ana Lee", role: "guest" as const };
const lena = { name: "Lena Ortiz", role: "host" as const };
const agents = (worker: string) => ({ kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "idle", active: null, backend: "claude" }, { name: worker, role: "eng", state: "idle", active: null, backend: "claude" }] });
/** A page on the machine of whoever wrote it, and a pull request, as an agent names them in a reply. */
const names = "\n\nOpened PR #12.\n\n```preview\n{\"url\":\"http://localhost:3000/\",\"title\":\"Home page\"}\n```";
const reply = (id: string, text: string): ChatEvent => ({ type: "reply", id, at: 2_000, file: "f", seq: null, is_final: true, text });

let joined = false;
/** This Mac is in `other` too. */
let inOther = false;
let opened: string | null = null;
/** Each project's Concierge is stopped at a numbered choice on its screen. */
let asking = false;
/** The other host's project has no agents running. */
let closed = false;
const busy = (worker: string) => {
  const st = agents(worker);
  st.agents[0].state = "busy";
  return st;
};
/** This Mac's projects listed before "Harbor". */
const more: unknown[] = [];
/** Every command the window asked for, with what it named. */
const asked: { cmd: string; args: Record<string, unknown> }[] = [];
/** What the backend lets a guest run; on a hosting Mac it refuses the rest when they name the joined project. */
const guestSafe = new Set([...readFileSync("src-tauri/src/lib.rs", "utf8").match(/const GUEST_SAFE: &\[&str\] = &\[([\s\S]*?)\n\];/)![1].replace(/\/\/.*/g, "").matchAll(/"(\w+)"/g)].map((m) => m[1]));
const refused = ({ cmd, args }: (typeof asked)[number]) => !guestSafe.has(cmd) && [ROOM, OTHER].some((id) => JSON.stringify(args).includes(id));
const sent = () => asked.filter((a) => a.cmd === "chat_send").map((a) => a.args);
const libraryReads = () => asked.filter((a) => a.cmd === "library_list" && a.args.id === ROOM).length;
/** A picture in this Mac's own thread, as its backend sends it: by reference to the thread's file. */
const PNG = "data:image/png;base64,aGVsbG8=";
const pier = `yoke-image:own.120.0.${PNG.length}`;
const threads: Record<string, ChatEvent[]> = {
  own: [{ type: "sent", id: "o1", at: 1_000, text: "Fix the pier lights", to: "own", label: "Concierge" }, reply("o1", `Fixed.\n\n\`\`\`sh\nnpm test\n\`\`\`${names}\n\n![Pier](${pier})`)],
  [ROOM]: [
    { type: "sent", id: "r1", at: 1_000, text: "Plan the launch", to: ROOM, label: "Concierge", author: lena },
    // The other host's reply naming a picture in this Mac's own thread.
    reply("r1", `Planned.\n\n\`\`\`sh\nnpm run launch\n\`\`\`${names}\n\n![Yours](${pier})`),
    { type: "sent", id: "r2", at: 3_000, text: "Add a countdown", to: ROOM, label: "Concierge", author: ana },
  ],
  [OTHER]: [{ type: "sent", id: "t1", at: 1_000, text: "Map the coast", to: OTHER, label: "Concierge", author: { name: "Omar Diaz", role: "host" as const } }],
};

async function backend(cmd: string, args: Record<string, unknown>): Promise<unknown> {
  if (joined && refused({ cmd, args })) throw { kind: "host_only", message: "Only the owner can do that." };
  const id = args.id as string;
  const views = [...(joined ? [{ ...room }] : []), ...(inOther ? [{ ...otherRoom }] : [])];
  switch (cmd) {
    case "app_mode": return { mode: "host", rooms: views };
    case "guest_view": return views.find((v) => v.room === id) ?? null;
    case "guest_join": return String(args.link).includes(OTHER) ? ((inOther = true), { ...otherRoom }) : ((joined = true), { ...room });
    case "guest_leave": return void (id === OTHER ? (inOther = false) : (joined = false));
    case "take_join_link": {
      const link = opened;
      opened = null;
      return link;
    }
    case "list_projects": return [...more, own, ...(joined ? [shared] : []), ...(inOther ? [other] : [])];
    // As the backend's report does, it lists only this Mac's own projects.
    case "ensure_project_swarms": return { projects: [...more, own], ready: [...more, own], failed: [], blocked: [], message: null };
    case "kitchen_status":
      if (closed && id === ROOM) return { kind: "agents_closed", message: "This project's agents aren't running right now.", owner_agents: [] };
      return (asking ? busy : agents)(id === ROOM ? "comet" : id === OTHER ? "tern" : "gull");
    case "agent_prompts": return { prompts: asking ? [{ id: `ask-${id}`, project: id, agent: "sous", question: "Do you want to proceed?", options: ["Yes", "No"] }] : [], unread: [] };
    case "has_beads": return true;
    case "chat_history": return [...threads[id]];
    case "chat_poll":
    case "chat_outbox": return { events: [...threads[id]], errors: [], agent_requests: [], cursor: 1, full: true };
    case "chat_send": return { type: "sent", id: `s${asked.length}`, at: Date.now(), text: args.text, to: args.to, label: "Concierge", ...(id === "own" ? {} : { author: ana }) };
    // As the backend: the list itself unless asked with `known`.
    case "beads_list": return "known" in args ? { version: 1, beads: [] } : [];
    case "library_list": return [];
    case "room_memory": return { state: "ready", moments: [], feedback: [], missing: [] };
    case "relay_up": return true;
    case "auth_person": return { user_id: "user_ana", name: "Ana Lee", email: "", org: null, org_name: null };
    case "host_name": return "Ana Lee";
    case "accounts_list": return [];
    case "agent_aliases": return { projects: {} };
    case "chat_image": return PNG;
    case "dm_conversations": return { me: null, conversations: [] };
    default: return null;
  }
}

const root = () => document.getElementById("app")!;
/** The projects sit in the sidebar's dropdown: open it before reading them. */
const projectsOpen = (selector: string) => {
  if (selector.includes(".projects") && !root().querySelector(".project-menu")) root().querySelector<HTMLButtonElement>(".project-switch")?.click();
};
const texts = (selector: string) => (projectsOpen(selector), [...root().querySelectorAll<HTMLElement>(selector)].map((e) => e.textContent!.trim()));
const buttons = (within: string) => (projectsOpen(within), [...root().querySelectorAll<HTMLButtonElement>(`${within} button`)]);
const named = (name: string) => (b: HTMLElement) => !b.hidden && (b.textContent!.trim() === name || b.getAttribute("aria-label") === name);
const has = (within: string, name: string) => buttons(within).some(named(name));
const press = (within: string, name: string) => buttons(within).find(named(name))!.click();
const row = (name: string) => (projectsOpen(".projects"), [...root().querySelectorAll<HTMLElement>(".projects > li")]).find((li) => li.querySelector(".name")!.textContent!.startsWith(name))!;
/** What the Browse all window offers on a project's row, by each button's label. */
function rowActions(name: string): (string | null)[] {
  projectsOpen(".projects");
  root().querySelector<HTMLButtonElement>(".project-menu .browse")!.click();
  const dialog = document.querySelector<HTMLDialogElement>("dialog.project-browser")!;
  const li = [...dialog.querySelectorAll("li")].find((x) => x.querySelector(".name-text")!.textContent === name)!;
  const labels = [...li.querySelectorAll("button:not(.proj)")].map((b) => b.getAttribute("aria-label"));
  dialog.querySelector<HTMLButtonElement>(".dialog-x")!.click();
  return labels;
}
/** Opens a project from the sidebar. */
async function open(name: string) {
  row(name).querySelector<HTMLButtonElement>(".proj")!.click();
  await waitFor(() => expect(texts(".agents .name")).toContain(name === "Harbor" ? "gull" : name === "Comet" ? "tern" : "comet"));
}
/** Opens `name` and the thread of its first message, where the answers are. */
async function openAnswers(name: string) {
  await open(name);
  await waitFor(() => expect(root().querySelector(".thread .thread-bar")).not.toBeNull());
  root().querySelector<HTMLButtonElement>(".thread .thread-bar")!.click();
  await waitFor(() => expect(root().querySelector(".thread-panel [data-msg]")).not.toBeNull());
}
/** The system hands Yoke an invite link. */
async function openLink(link: string) {
  opened = link;
  listeners.get("join-link")!({ payload: "" });
  await waitFor(() => expect(opened).toBeNull());
}
/** Types in the message box and presses Send. */
async function say(words: string) {
  const before = sent().length;
  const box = root().querySelector<TextBox>(".composer-wrap .vc-text")!;
  box.value = words;
  box.dispatchEvent(new Event("input", { bubbles: true }));
  root().querySelector<HTMLButtonElement>(".composer-wrap .vc-send")!.click();
  await waitFor(() => expect(sent()).toHaveLength(before + 1));
  return sent().at(-1)!;
}

/** Starts the window, as a launch does. The one before it stops first, as quitting stops it:
 *  left running, its polls go on asking the same backend. */
async function launch() {
  stopAppTimers();
  vi.resetModules();
  // A fresh copy: no pause before a redraw is on the page, as in src/vitestSetup.ts.
  (await import("./scrollStill")).STILL.ms = 0;
  asked.length = 0;
  document.body.innerHTML = '<div id="app"></div>';
  await import("./main");
  await waitFor(() => expect(texts(".projects .name").length).toBe(1 + Number(joined) + Number(inOther)));
  // The own project's swarm is checked before it can be written to.
  await waitFor(() => expect(texts(".agents .name")).toContain("gull"));
}

const quiet = (["log", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
// The app's polls and batched redraws run on Node's timers, which outlive this file's window: a
// redraw still waiting when the file ends would reach for a requestAnimationFrame that's gone.
const timeouts = vi.spyOn(globalThis, "setTimeout");
const intervals = vi.spyOn(globalThis, "setInterval");
const cleared = vi.spyOn(globalThis, "clearInterval");
function stopAppTimers() {
  for (const r of timeouts.mock.results) if (r.type === "return") clearTimeout(r.value);
  for (const r of intervals.mock.results) if (r.type === "return") clearInterval(r.value);
}
/** Makes every poll still running come due now, as any of them can on a busy Mac. */
async function pollsComeDue() {
  const stopped = new Set(cleared.mock.calls.map(([timer]) => timer));
  intervals.mock.calls.forEach(([poll], i) => {
    if (!stopped.has(intervals.mock.results[i].value)) (poll as () => void)();
  });
  await new Promise((r) => setTimeout(r, 50));
}
beforeAll(async () => {
  // Without an observer, each picture loads as soon as it is drawn.
  vi.stubGlobal("IntersectionObserver", undefined);
  invoke.mockImplementation((cmd: string, args: Record<string, unknown> = {}) => {
    asked.push({ cmd, args });
    return backend(cmd, args);
  });
  await launch();
}, 60_000);
afterAll(async () => {
  // Right after a redraw, a background read's redraw waits out the rest of SOON_BATCH: it is
  // still waiting when the file ends, and once its time is up nothing may ask for a frame.
  const frame = vi.fn();
  let waiting = 0;
  // The clock stands still, so the wait is there however long the redraw takes.
  const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now());
  try {
    const { render } = await import("./app");
    const { SOON } = await import("./renderSoon");
    // Before the redraw: one that itself asks for a background redraw has set the timer already.
    const armed = timeouts.mock.calls.length;
    render();
    render(SOON);
    // Rounded: the app works the delay out from fractions of a millisecond.
    waiting = timeouts.mock.calls.slice(armed).filter(([, ms]) => Math.round(Number(ms)) === SOON_BATCH.ms).length;
  } finally {
    clock.mockRestore();
    stopAppTimers();
    vi.stubGlobal("requestAnimationFrame", frame);
    await new Promise((done) => setTimeout(done, SOON_BATCH.ms + 200));
    [...quiet, timeouts, intervals, cleared].forEach((spy) => spy.mockRestore());
    vi.unstubAllGlobals();
  }
  expect(waiting, "render(SOON) right after a redraw should wait on a timer").toBeGreaterThan(0);
  expect(frame).not.toHaveBeenCalled();
});

it("keeps the Claude account picker attached and focused through a roster refresh", TESTS, async () => {
  const { refreshProject } = await import("./app");
  await open("Harbor");
  press(".panel", "Add agents to Harbor");
  press('[role="dialog"][aria-label="Add agents to Yoke"]', "Claude");
  const dialog = root().querySelector<HTMLElement>('[role="dialog"][aria-label="Add agents to Yoke"]')!;
  try {
    const picker = dialog.querySelector<HTMLSelectElement>('select[name="account"]')!;
    await waitFor(() => expect(picker.options.length).toBeGreaterThan(0));
    picker.focus();
    const removed: Node[] = [];
    const recordRemovals = (changes: MutationRecord[]) => {
      for (const change of changes) removed.push(...change.removedNodes);
    };
    const observer = new MutationObserver(recordRemovals);
    observer.observe(root(), { childList: true, subtree: true });
    try {
      await refreshProject(own.id);
      recordRemovals(observer.takeRecords());
      expect(removed.some((node) => node.contains(picker))).toBe(false);
      expect(document.activeElement).toBe(picker);
    } finally {
      observer.disconnect();
    }
  } finally {
    press('[role="dialog"][aria-label="Add agents to Yoke"]', "Close");
  }
});

describe("a Mac that hosts a project, invited to someone else's", TESTS, () => {
  it("opens the invite on its Add project screen and joins only on the person's click", async () => {
    await openLink(LINK);
    await waitFor(() => expect(document.querySelector(".toast")?.textContent ?? texts("main h2")[0]).toBe("Join with a link"));
    expect(root().querySelector<HTMLTextAreaElement>("main textarea[name=link]")!.value).toBe(LINK);
    expect(asked.some((a) => a.cmd === "guest_join")).toBe(false);

    press("main", "Join");
    await waitFor(() => expect(texts(".app-bar h1")).toEqual(["Rocket"]));
    expect(asked.find((a) => a.cmd === "guest_join")!.args).toEqual({ link: LINK, name: "Ana Lee" });
  });

  it("lists the shared project next to its own", () => {
    // The one just joined is open, so it comes first.
    expect(texts(".projects .name")).toEqual(["Rocket", "Harbor"]);
    expect(row("Harbor").querySelector<HTMLElement>(".proj")!.title).toContain("Hosted on this Mac");
    expect(row("Rocket").querySelector<HTMLElement>(".proj")!.title).toContain("Shared by Lena Ortiz");
    // Its own can still be forgotten; someone else's isn't this Mac's to forget.
    expect(rowActions("Harbor")).toEqual(["Rename Harbor", "Remove Harbor"]);
    expect(rowActions("Rocket")).toEqual(["Leave Rocket"]);
  });

  it("keeps joined Owner controls separate from its own projects' tools", async () => {
    await openAnswers("Rocket");
    expect(texts(".app-bar .meta")).toEqual(["You're Ana Lee, Admin"]);
    expect(texts(".thread .msg.them .who b")).toContain("Lena Ortiz");
    expect(texts(".thread .msg.me .bubble").join()).toContain("Add a countdown");
    expect(texts(".thread .msg.me .bubble").join()).not.toContain("Plan the launch");
    expect(has("", "Leave project…")).toBe(true);
    for (const control of ["Ship", "Use"]) expect(has(".app-bar", control), control).toBe(true);
    expect(has(".side", "Invite people"), "Invite people beside People").toBe(true);
    // The host's app answers an admitted Owner's Memory with what its own Memory found.
    expect(has("", "Memory")).toBe(true);
    // Enabled: the host's app adds an Owner's agent on the host's Mac.
    expect(buttons(".panel").find(named("Add agents to Rocket"))?.disabled).toBe(false);
    for (const control of ["Terminal", "Read aloud", "Run in terminal (pastes it; you press Return)", "Cancel this message", "More about comet"]) expect([control, has("", control)]).toEqual([control, false]);
    // A picture, screenshot or sketch from this Mac goes inside the message.
    for (const control of ["Attach a file", "Take a screenshot", "Draw on a canvas"]) expect([control, has("", control)]).toEqual([control, true]);
    expect(root().querySelector('input[name="keep-improving"], .panel .remote-switch')).toBeNull();
  });

  it("is still the host of its own", async () => {
    await openAnswers("Harbor");
    expect(texts(".app-bar .meta")).toEqual([]);
    expect(texts(".thread .msg.me .bubble").join()).toContain("Fix the pier lights");
    expect(has("", "Leave project…")).toBe(false);
    for (const control of ["Invite people", "Add agents to Harbor", "Ship", "Use", "Memory", "Terminal", "Attach a file", "Take a screenshot", "Draw on a canvas", "Run in terminal (pastes it; you press Return)"]) expect([control, has("", control)]).toEqual([control, true]);
    // Its Keep improving switch is in Settings now, not the agents panel.
    expect(root().querySelector('.panel input[name="keep-improving"]')).toBeNull();
  });

  it("shows a picture from its own thread, and never one the shared project's messages name", async () => {
    const picture = (name: string) => root().querySelector<HTMLImageElement>(`.thread-panel .message-image img[alt="${name}"]`)!;
    await openAnswers("Harbor");
    await waitFor(() => expect(picture("Pier").getAttribute("src")).toBe(PNG));
    await openAnswers("Rocket");
    await waitFor(() => expect(picture("Yours (couldn't load)")).not.toBeNull());
    expect(picture("Yours (couldn't load)").getAttribute("src")).toBeNull();
    expect(asked.filter((a) => a.cmd === "chat_image").map((a) => a.args)).toEqual([{ id: "own", reference: pier }]);
  });

  it("never loads a page on the other host's machine from its own", async () => {
    const load = () => buttons(".thread-panel").find(named("Load live page"))!;
    await openAnswers("Harbor");
    expect(load().disabled).toBe(false);
    await openAnswers("Rocket");
    expect(load().disabled).toBe(true);
  });

  it("sends what is written in each project only there", async () => {
    await openAnswers("Rocket");
    expect(await say("@Harbor hello")).toMatchObject({ id: ROOM, to: ROOM, text: "@Harbor hello" });
    expect(await say("@comet hello")).toMatchObject({ id: ROOM, to: ROOM, cook: "comet" });
    await openAnswers("Harbor");
    expect(await say("@Rocket hello")).toMatchObject({ id: "own", to: "own", text: "@Rocket hello" });
  });

  it("doesn't send what is said in the shared project on a pause until the person turns that on there", async () => {
    const autoSend = () => root().querySelector(".composer-wrap [role=switch]")!.getAttribute("aria-checked");
    await openAnswers("Harbor");
    expect(autoSend()).toBe("true");
    await openAnswers("Rocket");
    expect(autoSend()).toBe("false");
    root().querySelector<HTMLElement>(".composer-wrap [role=switch]")!.click();
    expect(autoSend()).toBe("true");
    root().querySelector<HTMLElement>(".composer-wrap [role=switch]")!.click();
    await openAnswers("Harbor");
    expect(autoSend()).toBe("true");
  });

  it("counts what is new in the shared project while its own is open", async () => {
    await openAnswers("Harbor");
    expect(row("Rocket").querySelector(".unread-badge")).toBeNull();
    threads[ROOM].push({ type: "sent", id: "r3", at: Date.now(), text: "Shall we launch?", to: ROOM, label: "Concierge", author: lena });
    listeners.get("guest-changed")!({ payload: null });
    await waitFor(() => expect(row("Rocket").querySelector(".unread-badge")?.textContent).toBe("1"));
    expect(row("Harbor").querySelector(".unread-badge")).toBeNull();
  });

  it("drops the shared project's agents once its host says none are running", async () => {
    await open("Rocket");
    const app = await import("./app");
    closed = true;
    try {
      listeners.get("guest-changed")!({ payload: null });
      await waitFor(() => expect(app.state.status.get(ROOM)).toMatchObject({ kind: "agents_closed" }));
      await waitFor(() => expect(texts(".panel .note")).toContain("This project's agents aren't running right now."));
    } finally {
      closed = false;
      listeners.get("guest-changed")!({ payload: null });
    }
    await waitFor(() => expect(texts(".agents .name")).toContain("comet"));
  });

  it("never asks this Mac's own tools about the shared project", async () => {
    await openAnswers("Rocket");
    const app = await import("./app");
    for (const view of ["board", "library", "memory", "deploy", "shipped", "chat"] as const) {
      app.setView(view);
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(guestSafe.has("chat_send")).toBe(true);
    expect(asked.some((a) => a.cmd === "chat_history" && a.args.id === ROOM)).toBe(true);
    // Memory, too, comes from the host's app over the room.
    expect(asked.some((a) => a.cmd === "room_memory" && a.args.id === ROOM)).toBe(true);
    // A pull request's state is asked for wherever one is named; the refusal shows as "state unavailable".
    expect(new Set(asked.filter(refused).map((a) => a.cmd))).toEqual(new Set(["pull_request"]));
    // Nor does it look for the shared project's swarm, which runs on the host's Mac.
    expect(new Set(asked.filter((a) => a.cmd === "ensure_project_swarms").map((a) => a.args.host))).toEqual(new Set(["local"]));
  });

  it("opens the project when its own invite is opened again, and opens the Join form for another", async () => {
    await openAnswers("Harbor");
    await openLink(LINK);
    await waitFor(() => expect(texts(".app-bar h1")).toEqual(["Rocket"]));
    expect(document.querySelector(".toast")?.textContent).toContain("You're already in Rocket. Yoke opened it.");
    document.querySelector(".toast")?.remove();
    await openLink(OTHER_LINK);
    await waitFor(() => expect(root().querySelector<HTMLTextAreaElement>("main textarea[name=link]")?.value).toBe(OTHER_LINK));
    expect(document.querySelector(".toast")).toBeNull();
    await openLink(LINK);
    await waitFor(() => expect(texts(".app-bar h1")).toEqual(["Rocket"]));
  });

  it("has both projects at the next launch", async () => {
    await launch();
    expect(texts(".projects .name")).toEqual(["Harbor", "Rocket"]);
    await openAnswers("Rocket");
    expect(texts(".app-bar .meta")).toEqual(["You're Ana Lee, Admin"]);
  });

  it("keeps its own project when it leaves the shared one", async () => {
    (await import("./app")).setView("library");
    await waitFor(() => expect(libraryReads()).toBe(1));
    (await import("./app")).setView("chat");
    press("main", "Leave project…");
    expect(root().querySelector("main")?.textContent).toContain("Leave? To come back, you'd need a secret link Lena Ortiz hasn't revoked, or a new invite.");
    press("main", "Leave project");
    await waitFor(() => expect(texts(".projects .name")).toEqual(["Harbor"]));
    expect(asked.some((a) => a.cmd === "guest_leave")).toBe(true);
    await waitFor(() => expect(texts(".app-bar h1")).toEqual(["Harbor"]));
    expect(has("", "Invite people")).toBe(true);
    expect(await say("Still here")).toMatchObject({ id: "own", to: "own" });
  });

  it("reads the shared project afresh when it joins again", async () => {
    threads[ROOM].push({ type: "sent", id: "r4", at: Date.now(), text: "We launched", to: ROOM, label: "Concierge", author: lena });
    await openLink(LINK);
    await waitFor(() => expect(texts("main h2")[0]).toBe("Join with a link"));
    press("main", "Join");
    await waitFor(() => expect(texts(".thread .msg.them .bubble").join()).toContain("We launched"));
    (await import("./app")).setView("library");
    await waitFor(() => expect(libraryReads()).toBe(2));
    (await import("./app")).setView("chat");
  });

  it("stays in the project opened while it was still leaving the other", async () => {
    const app = await import("./app");
    const cleanup = vi.spyOn(await import("./components/libraryView"), "forgetLibrary").mockImplementationOnce(() => {
      throw new Error("Library cleanup failed");
    });
    more.push({ ...own, id: "buoy", name: "Buoy" });
    try {
      await app.loadProjects();
      await openAnswers("Rocket");
      press("main", "Leave project…");
      press("main", "Leave project");
      row("Harbor").querySelector<HTMLButtonElement>(".proj")!.click();
      await waitFor(() => expect(texts(".projects .name")).toEqual(["Harbor", "Buoy"]));
      expect(texts(".app-bar h1")).toEqual(["Harbor"]);
      expect(cleanup).toHaveBeenCalledWith(ROOM);
    } finally {
      cleanup.mockRestore();
      more.pop();
      await app.loadProjects();
    }
  });
});

describe("a Mac in two shared projects at once", TESTS, () => {
  beforeAll(async () => {
    joined = true;
    inOther = false;
    await launch();
  }, 60_000);
  afterAll(() => void (inOther = false));

  it("joins the second without leaving the first, and lists both", async () => {
    await open("Rocket");
    await openLink(OTHER_LINK);
    await waitFor(() => expect(has("main form", "Join")).toBe(true));
    press("main form", "Join");
    await waitFor(() => expect(texts(".app-bar h1")).toEqual(["Comet"]));
    expect(asked.some((a) => a.cmd === "guest_leave")).toBe(false);
    expect(texts(".projects .name-text")).toEqual(["Comet", "Rocket", "Harbor"]);
    expect(row("Rocket").querySelector<HTMLElement>(".proj")!.title).toContain("Shared by Lena Ortiz");
    expect(row("Comet").querySelector<HTMLElement>(".proj")!.title).toContain("Shared by Omar Diaz");
  });

  it("is its own person in each, and sends each message to the project it was written in", async () => {
    await open("Comet");
    expect(texts(".app-bar .meta")).toEqual(["You're Ana Lee, Collaborator"]);
    expect(await say("For Omar")).toMatchObject({ id: OTHER, to: OTHER });
    await open("Rocket");
    expect(texts(".app-bar .meta")).toEqual(["You're Ana Lee, Admin"]);
    expect(await say("For Lena")).toMatchObject({ id: ROOM, to: ROOM });
    await open("Harbor");
    expect(await say("For me")).toMatchObject({ id: "own", to: "own" });
    // Nothing that only a host may run was asked of either shared project.
    expect(new Set(asked.filter(refused).map((a) => a.cmd))).toEqual(new Set(["pull_request"]));
  });

  it("takes in what one of them says while another is on screen", async () => {
    await open("Rocket");
    const { chat } = await import("./chat");
    threads[OTHER].push(reply("t1", "The coast is mapped."));
    asked.length = 0;
    listeners.get("guest-changed")!({ payload: OTHER });
    await waitFor(() => expect(chat.threads.get(OTHER)?.at(-1)).toMatchObject({ text: "The coast is mapped." }));
    // The event names the project that changed: the others' threads aren't read again for it. The
    // chat's own poll reads each project's channels too, so `guest_view` can't tell.
    expect(asked.filter((a) => a.cmd === "chat_history").map((a) => a.args.id)).toEqual([OTHER]);
  });

  it("leaves one and stays in the other, also after a restart", async () => {
    await open("Rocket");
    press("main", "Leave project…");
    press("main", "Leave project");
    await waitFor(() => expect(texts(".projects .name-text")).toEqual(["Harbor", "Comet"]));
    expect(asked.filter((a) => a.cmd === "guest_leave").map((a) => a.args)).toEqual([{ id: ROOM }]);
    await launch();
    expect(texts(".projects .name-text")).toEqual(["Harbor", "Comet"]);
    await open("Comet");
    expect(texts(".app-bar .meta")).toEqual(["You're Ana Lee, Collaborator"]);
  });

  it("counts what comes in the shared project not on screen as unread, and not what comes in the one that is", async () => {
    const { state } = await import("./app");
    const front = [vi.spyOn(document, "hasFocus").mockReturnValue(true), vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")];
    const role = state.role;
    try {
      // The sidebar's direct-message row is drawn from this read, which can end before or after it.
      await (await import("./dm")).refreshDms();
      // A Mac with no project of its own has the same several rooms.
      state.role = "guest";
      await open("Comet");
      const badges = () => asked.filter((a) => a.cmd === "set_badge").map((a) => a.args.count);
      const { chat } = await import("./chat");
      asked.length = 0;
      threads[OTHER].push(reply("t2", "Seen as it came."));
      listeners.get("guest-changed")!({ payload: OTHER });
      await waitFor(() => expect(chat.threads.get(OTHER)?.at(-1)).toMatchObject({ text: "Seen as it came." }));
      expect(badges()).toEqual([]);
      const { noteThread } = await import("./attention");
      const before = chat.threads.get(OTHER)!;
      // Rocket is behind: this Mac has left it in this test, so its thread is told directly.
      noteThread(ROOM, before, ana);
      noteThread(ROOM, [...before, { type: "sent", id: "t3", at: 9_000, text: "Not seen yet", to: ROOM, label: "Concierge", author: lena }], ana);
      expect(badges()).toEqual([1]);
    } finally {
      state.role = role;
      front.forEach((s) => s.mockRestore());
    }
  });

  it("goes on showing a project its host moved to a room this Mac was already in", async () => {
    const { state } = await import("./app");
    joined = true;
    await launch();
    const { state: now } = await import("./app");
    await open("Rocket");
    joined = false;
    Object.assign(otherRoom, { moved_from: [ROOM] });
    listeners.get("guest-changed")!({ payload: ROOM });
    await waitFor(() => expect(now.joined.map((v) => v.room)).toEqual([OTHER]));
    await waitFor(() => expect(now.selected).toBe(OTHER));
    delete otherRoom.moved_from;
    expect(state).not.toBe(now);
  });

  it("follows a project its host moved to a new room", async () => {
    const { state } = await import("./app");
    await open("Comet");
    const to = "e".repeat(32);
    const was = { ...otherRoom };
    threads[to] = threads[OTHER];
    Object.assign(otherRoom, { room: to });
    Object.assign(other, { id: to });
    listeners.get("guest-changed")!({ payload: to });
    await waitFor(() => expect(state.selected).toBe(to));
    expect(state.joined.map((v) => v.room)).toEqual([to]);
    expect(texts(".projects .name-text")).toEqual(["Comet", "Harbor"]);
    Object.assign(otherRoom, was);
    Object.assign(other, { id: OTHER });
  });

  it("keeps a direct message being typed open, with its words, when the project moves to a new room", async () => {
    inOther = true;
    await launch();
    const { state } = await import("./app");
    const { openDm, closeDm, dmOpen } = await import("./dm");
    await open("Comet");
    openDm(OTHER, "user_omar");
    const box = () => root().querySelector<HTMLTextAreaElement>(".dm-panel .dm-box");
    await waitFor(() => expect(box()).not.toBeNull());
    box()!.value = "Before you ship the map";
    const to = "f".repeat(32);
    const was = { ...otherRoom };
    threads[to] = threads[OTHER];
    try {
      Object.assign(otherRoom, { room: to });
      Object.assign(other, { id: to });
      listeners.get("guest-changed")!({ payload: OTHER });
      await waitFor(() => expect(state.selected).toBe(to));
      await waitFor(() => expect(box()?.value).toBe("Before you ship the map"));
      expect(dmOpen(to)).toBe("user_omar");
      expect(asked.some((a) => a.cmd === "dm_conversation" && a.args.id === to)).toBe(true);
      closeDm();
    } finally {
      Object.assign(otherRoom, was);
      Object.assign(other, { id: OTHER });
    }
  });

  it("takes a direct message to no project when it can't tell which one moved", async () => {
    joined = true;
    inOther = true;
    await launch();
    await open("Comet");
    const { openDm, dmOpen } = await import("./dm");
    openDm(OTHER, "user_omar");
    const box = () => root().querySelector<HTMLTextAreaElement>(".dm-panel .dm-box");
    await waitFor(() => expect(box()).not.toBeNull());
    box()!.value = "For Omar alone";
    const to = "a".repeat(32);
    const was = { ...otherRoom };
    threads[to] = threads[OTHER];
    try {
      // Both rooms went and one came: it can be either's.
      joined = false;
      Object.assign(otherRoom, { room: to });
      Object.assign(other, { id: to });
      listeners.get("guest-changed")!({ payload: OTHER });
      const { state } = await import("./app");
      await waitFor(() => expect(state.joined.map((v) => v.room)).toEqual([to]));
      await waitFor(() => expect(state.projects.map((p) => p.id)).toContain(to));
      expect(dmOpen(to)).toBeNull();
      expect(asked.some((a) => a.cmd === "dm_conversation" && a.args.id === to)).toBe(false);
      openDm(to, "user_omar");
      await waitFor(() => expect(box()?.value).toBe(""));
    } finally {
      Object.assign(otherRoom, was);
      Object.assign(other, { id: OTHER });
    }
  });

  it("keeps a direct message being typed when the project moves to a room this Mac was already in", async () => {
    joined = true;
    inOther = true;
    await launch();
    await open("Rocket");
    const { openDm, closeDm } = await import("./dm");
    openDm(ROOM, "user_lena");
    const box = () => root().querySelector<HTMLTextAreaElement>(".dm-panel .dm-box");
    await waitFor(() => expect(box()).not.toBeNull());
    box()!.value = "About the countdown";
    try {
      joined = false;
      Object.assign(otherRoom, { moved_from: [ROOM] });
      listeners.get("guest-changed")!({ payload: ROOM });
      const { state } = await import("./app");
      await waitFor(() => expect(state.selected).toBe(OTHER));
      await waitFor(() => expect(box()?.value).toBe("About the countdown"));
      closeDm();
    } finally {
      delete otherRoom.moved_from;
    }
  });
});

describe("a Mac that hosts a project, joined to someone else's as a Viewer", TESTS, () => {
  beforeAll(async () => {
    Object.assign(room, { access: "viewer" });
    joined = true;
    asking = true;
    await launch();
  }, 60_000);
  afterAll(() => {
    Object.assign(room, { access: "owner" });
    asking = false;
  });

  it("can only view the shared project: no message box, steer, attachments or prompt cards", async () => {
    await open("Rocket");
    expect(texts(".app-bar .meta")).toEqual(["You're Ana Lee, Viewer"]);
    const box = root().querySelector<HTMLTextAreaElement>(".composer-wrap.view-only textarea")!;
    expect([box.disabled, box.placeholder]).toEqual([true, "You can view only"]);
    expect(root().querySelector(".composer-wrap .vc-send")).toBeNull();
    for (const control of ["Attach a file", "Take a screenshot", "Draw on a canvas"]) expect([control, has("", control)]).toEqual([control, false]);
    await (await import("./agentPrompts")).readPrompts(shared, busy("comet") as never);
    await pollsComeDue();
    expect(asked.some((a) => a.cmd === "agent_prompts" && a.args.id === ROOM)).toBe(false);
    expect(root().querySelector(".agent-prompt")).toBeNull();
  });

  it("still writes, steers, attaches and answers prompts in its own project", async () => {
    await open("Harbor");
    const box = root().querySelector<TextBox>(".composer-wrap .vc-text")!;
    expect(box.disabled).toBe(false);
    expect(box.placeholder).toMatch(/^Message .+ — @ to ask several agents$/);
    for (const control of ["Attach a file", "Take a screenshot", "Draw on a canvas"]) expect([control, has("", control)]).toEqual([control, true]);
    await (await import("./agentPrompts")).readPrompts(own, busy("gull") as never);
    await waitFor(() => expect(texts(".agent-prompt .question")).toEqual(["Do you want to proceed?"]));
    expect(await say("Still writing here")).toMatchObject({ id: "own", to: "own" });
    const before = sent().length;
    box.value = "@gull use the v2 API";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", altKey: true, bubbles: true, cancelable: true }));
    await waitFor(() => expect(sent()).toHaveLength(before + 1));
    expect(sent().at(-1)).toMatchObject({ id: "own", to: "own", text: "use the v2 API", cook: "gull", steer: true });
  });

  it("counts words left in its own message box while the shared project is open", async () => {
    const { hasComposerDrafts } = await import("./components/composer");
    await open("Harbor");
    const box = () => root().querySelector<TextBox>(".composer-wrap .vc-text")!;
    box().value = "half a thought";
    box().dispatchEvent(new Event("input", { bubbles: true }));
    await open("Rocket");
    expect(hasComposerDrafts()).toBe(true);
    await open("Harbor");
    expect(box().value).toBe("half a thought");
    box().value = "";
    box().dispatchEvent(new Event("input", { bubbles: true }));
    expect(hasComposerDrafts()).toBe(false);
  });
});

describe("a Mac that hosts a project, waiting to be let in to someone else's", TESTS, () => {
  const said = threads[ROOM];
  beforeAll(async () => {
    Object.assign(room, { admitted: false });
    threads[ROOM] = [];
    joined = true;
    await launch();
  }, 60_000);
  afterAll(() => {
    // Left on the Board by a failure here, the next launches would open there, with no agents listed.
    localStorage.removeItem("yoke.view");
    Object.assign(room, { admitted: true });
    threads[ROOM] = said;
  });

  it("stops its own Board when the notice takes its place", async () => {
    const app = await import("./app");
    const ownReads = () => asked.filter((a) => a.cmd === "beads_list" && a.args.id === "own").length;
    await open("Harbor");
    app.setView("board");
    await waitFor(() => expect(root().querySelector("main.board .board-top, main.board .board-state, main.board .lanes")).not.toBeNull());
    await new Promise((r) => setTimeout(r, 50));
    const before = ownReads();
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(ownReads()).toBeGreaterThan(before));
    row("Rocket").querySelector<HTMLButtonElement>(".proj")!.click();
    await waitFor(() => expect(root().querySelector("main.waiting-room")?.textContent).toContain("Waiting to be let in"));
    await new Promise((r) => setTimeout(r, 50));
    const after = ownReads();
    window.dispatchEvent(new Event("focus"));
    await pollsComeDue();
    expect(ownReads()).toBe(after);
    for (const view of ["library", "chat"] as const) {
      app.setView(view);
      await waitFor(() => expect(root().querySelector(view === "chat" ? "main.chat" : "main.waiting-room")?.textContent, view).toContain("Waiting to be let in"));
    }
  });
});

describe("a Mac that hosts a project, removed from someone else's", TESTS, () => {
  beforeAll(async () => {
    Object.assign(room, { removed: true });
    joined = true;
    await launch();
  }, 60_000);
  afterAll(() => {
    Object.assign(room, { removed: false });
  });

  it("can leave from the notice on the Board and from the sidebar, and has no message box", async () => {
    const app = await import("./app");
    await open("Rocket");
    expect(root().querySelector(".composer-wrap .vc-send")).toBeNull();
    const box = root().querySelector<HTMLTextAreaElement>(".composer-wrap.view-only textarea")!;
    expect([box.disabled, box.placeholder]).toEqual([true, "Lena Ortiz removed you from this project"]);
    app.setView("board");
    await waitFor(() => expect(root().querySelector("main.board .banner")?.textContent).toContain("Lena Ortiz removed you from this project."));
    expect(has("main.board .banner", "Leave project")).toBe(true);
    expect(rowActions("Rocket")).toEqual(["Leave Rocket"]);
    expect(rowActions("Harbor")).not.toContain("Leave Harbor");
  });

  it("leaves in one press of the notice's Leave and can then join another project", async () => {
    press("main .banner", "Leave project");
    await waitFor(() => expect(texts(".projects .name")).toEqual(["Harbor"]));
    expect(asked.some((a) => a.cmd === "guest_leave")).toBe(true);
    (await import("./app")).setView("chat");
    await openLink(OTHER_LINK);
    await waitFor(() => expect(texts("main h2")[0]).toBe("Join with a link"));
    expect(document.querySelector(".toast")?.textContent ?? "").not.toContain("before joining another project");
  });
});

describe("a Mac joined to someone else's project as a Team lead", TESTS, () => {
  beforeAll(async () => {
    Object.assign(room, { access: "lead" });
    joined = true;
    await launch();
  }, 60_000);
  afterAll(() => void Object.assign(room, { access: "owner" }));

  it("names the role in full at the top of the project", async () => {
    await open("Rocket");
    expect(texts(".app-bar .meta")).toEqual(["You're Ana Lee, Team lead"]);
  });
});

it("logs of a slow redraw only the time spent making the window's parts as building, and whether the window showed", TESTS, async () => {
  const { render } = await import("./app");
  let clock = 1_000_000;
  const now = vi.spyOn(performance, "now").mockImplementation(() => clock);
  const today = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600_000);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const make = document.createElement.bind(document);
  const making = vi.spyOn(document, "createElement").mockImplementationOnce((tag: string) => ((clock += 700), make(tag)));
  const frame = root().querySelector<HTMLElement>(":scope > .window")!;
  const place = frame.insertBefore.bind(frame);
  const placing = vi.spyOn(frame, "insertBefore").mockImplementationOnce((node, at) => ((clock += 5_000), place(node, at)));
  try {
    render();
    expect(asked.filter((a) => a.cmd === "log_ui" && String(a.args.line).startsWith("slow redraw")).at(-1)?.args.line).toMatch(/^slow redraw: 5700 ms, \d+ events in the thread on screen, 700 ms building it, window hidden$/);
  } finally {
    for (const spy of [now, today, hidden, making, placing]) spy.mockRestore();
  }
});
