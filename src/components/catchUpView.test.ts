// @vitest-environment happy-dom
import { beforeAll, beforeEach, expect, it, vi } from "vitest";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const call = vi.fn(async (): Promise<unknown> => null);
const state = { role: "host", projects: [p], joined: [] as unknown[], selected: "p" as string | null, view: "catchup", status: new Map<string, unknown>(), beads: new Map(), rooms: new Map(), mode: { kind: "view" } as { kind: string } };
const app = {
  call, state, render: vi.fn(), refreshProject: vi.fn(), initBeads: vi.fn(), showNotice: vi.fn(), statusWriter: vi.fn(), inboxShown: () => state.mode.kind === "inbox", selectedProject: () => p, select: vi.fn(),
  setView: vi.fn((view: string) => { state.view = view; app.render(); }),
  setMode: vi.fn((mode: { kind: string }) => { state.mode = mode; app.render(); }),
};
vi.mock("../app", () => app);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
let kept: Record<string, string> = {};
vi.stubGlobal("localStorage", { getItem: (k: string) => kept[k] ?? null, setItem: (k: string, v: string) => { kept[k] = v; }, removeItem: (k: string) => { delete kept[k]; } });

const sent = (id: string, at: number, text: string, over: object = {}) => ({ type: "sent", id, at, text, to: "p", label: "AD", ...over });
const answer = (id: string, at: number, text: string) => ({ type: "reply", id, at, file: `${id}-${at}.md`, seq: null, is_final: true, text });
const ASK = "<!-- yoke:needs-answer -->\nShip on Monday?";
const events = [
  sent("w", 1, "Draft the announcement"),
  sent("d", 2, "Which plan?"), answer("d", 3, "Unblocked task-ab1: I decided to use the small plan."),
  sent("a", 4, "Is the page ready?"), answer("a", 5, ASK),
];
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); };

async function start(thread: object[] = events) {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { threadPanel } = await import("./threadPanel");
  const page = await import("./catchUpView");
  const { withBuildBar } = await import("./toolbar");
  chat.threads.set("p", thread as never);
  chat.beadNeedsYou.set("p", new Set());
  app.render.mockImplementation(() => {
    page.leaveCatchUp();
    const main = state.view === "catchup" ? page.catchUpView(p as never) : state.view === "chat" ? chatView(p as never) : document.createElement("main");
    if (state.view === "board") main.className = "board";
    document.body.replaceChildren(...[withBuildBar(main, p as never), state.view === "chat" ? threadPanel(p as never, "") : null].filter((x) => x !== null));
  });
  app.render();
  await flush();
  return { chat, page };
}
const list = (name: string) => [...document.querySelectorAll<HTMLElement>(`section[aria-label="${name}"] .threads-item`)];
const words = (name: string) => list(name).map((r) => r.querySelector(".threads-about")!.textContent);
const back = () => document.querySelector<HTMLButtonElement>(".catch-up-back");

beforeAll(async () => { await start(); }, 60_000);
beforeEach(() => {
  vi.resetModules();
  kept = { "yoke.threads-read.p": JSON.stringify({ since: 0, at: {} }) };
  Object.assign(state, { role: "host", joined: [], view: "catchup", mode: { kind: "view" } });
  call.mockClear();
  document.body.replaceChildren();
});

it("lists what waits on the person, what they wait for, and what was decided", async () => {
  await start();
  expect(words("Your turn")).toEqual(["AD: Ship on Monday?"]);
  expect(words("Waiting on others")).toEqual(["Draft the announcement"]);
  expect(words("Decisions and updates")).toEqual(["AD: Unblocked task-ab1: I decided to use the small plan."]);
  expect(list("Decisions and updates")[0].textContent).toContain("Decision");
});

it("opens the question itself, and coming back finds it read but still waiting", async () => {
  await start();
  expect(list("Your turn")[0].textContent).toContain("New");
  list("Your turn")[0].click();
  await flush();
  expect(state.view).toBe("chat");
  expect(document.querySelector('.thread-panel [data-msg="a#0"]')!.textContent).toContain("Ship on Monday?");
  back()!.click();
  await flush();
  expect(state.view).toBe("catchup");
  expect(words("Your turn")).toEqual(["AD: Ship on Monday?"]);
  expect(list("Your turn")[0].textContent).not.toContain("New");
  expect(document.activeElement).toBe(list("Your turn")[0]);
});

it("sends and changes nothing by looking or going to a message", async () => {
  await start();
  for (const name of ["Your turn", "Waiting on others", "Decisions and updates"]) {
    list(name)[0].click();
    await flush();
    back()!.click();
    await flush();
  }
  const wrote = (call.mock.calls as unknown as [string][]).map(([cmd]) => cmd).filter((cmd) => /(^|_)(send|record|cancel|answer|act|save|update|close|approve)(_|$)/.test(cmd));
  expect(wrote).toEqual([]);
});

it("drops the question once it is answered", async () => {
  const { chat } = await start();
  chat.threads.set("p", [...events, sent("yes", 6, "Yes")] as never);
  app.render();
  expect(list("Your turn")).toEqual([]);
  expect(document.querySelector('section[aria-label="Your turn"]')!.textContent).toContain("Nothing waits on you.");
});

it("lists the tasks that need the Owner, and doesn't say nothing waits before they are read", async () => {
  const { chat } = await start([sent("x", 1, "Hi"), answer("x", 2, "Hello.")]);
  chat.beadNeedsYou.delete("p");
  app.render();
  expect(document.body.textContent).toContain("Reading this project's tasks…");
  expect(document.body.textContent).not.toContain("Nothing waits on you.");
  chat.beadNeedsYou.set("p", new Set(["y-1"]));
  chat.beadMarks.set("p", new Map([["y-1", { epic: false }]]) as never);
  app.render();
  expect(list("Your turn")).toHaveLength(1);
  list("Your turn")[0].click();
  expect(state.view).toBe("board");
  expect(back()).not.toBeNull();
});

it("shows every question, and the other lists ten at a time, as many as before on the way back", async () => {
  const many = Array.from({ length: 25 }, (_, i) => sent(`m${i}`, i + 1, `Ask ${i}`));
  const asks = Array.from({ length: 12 }, (_, i) => ({ type: "posted", id: `q${i}`, at: 30 + i, file: `q${i}.md`, text: `<!-- yoke:needs-answer -->\nQuestion ${i}?` }));
  await start([...many, ...asks]);
  expect(list("Your turn")).toHaveLength(12);
  expect(list("Waiting on others")).toHaveLength(10);
  [...document.querySelectorAll<HTMLButtonElement>(".catch-up button")].find((b) => b.textContent === "Show 10 more")!.click();
  expect(list("Waiting on others")).toHaveLength(20);
  list("Waiting on others")[15].click();
  await flush();
  back()!.click();
  await flush();
  expect(list("Waiting on others")).toHaveLength(20);
  expect(document.activeElement).toBe(list("Waiting on others")[15]);
});

it("takes the way back off once the person goes elsewhere", async () => {
  const { page } = await start();
  list("Waiting on others")[0].click();
  expect(back()).not.toBeNull();
  app.setView("library");
  app.setView("chat");
  expect(back()).toBeNull();
  // To another project's chat and back, too.
  app.setView("catchup");
  await flush();
  list("Waiting on others")[0].click();
  expect(back()).not.toBeNull();
  state.selected = "other";
  page.leaveCatchUp();
  state.selected = "p";
  app.render();
  expect(back()).toBeNull();
});

const room = (over: object = {}) => ({ room: "p", member: "m1", name: "Sam", connected: true, host_online: true, admitted: true, access: "owner", removed: false, problem: null, omitted_beads: 0, outbox: [], ...over });
it("gives an invited Admin who hosts nothing their own turn, and their message that waits for an Approve", async () => {
  Object.assign(state, { role: "guest", joined: [room({ outbox: [{ id: "o1", text: "Please add a page", at: 9, ack: { status: "held" } }] })] });
  const sam = { author: { role: "guest", id: "m1", name: "Sam" } };
  await start([sent("s", 1, "Ready?", sam), answer("s", 2, ASK), sent("t", 3, "Not Sam's"), answer("t", 4, "Fine.")]);
  expect(words("Your turn")).toEqual(["AD: Ship on Monday?"]);
  expect(words("Waiting on others")).toEqual(["Please add a page"]);
  expect(list("Waiting on others")[0].textContent).toContain("Waiting for an Approve");
  expect(words("Decisions and updates")).toEqual([]);
});

it("isn't offered to someone waiting to be let in", async () => {
  const { page } = await start();
  Object.assign(state, { role: "guest", joined: [room({ admitted: false })] });
  expect(page.catchUpShown(p as never)).toBe(false);
});
