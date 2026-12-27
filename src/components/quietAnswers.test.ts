// @vitest-environment happy-dom
// Which of the agents' answers keep the normal text colour (`needs-person`), and which are gray.
import { afterEach, beforeAll, expect, it, vi } from "vitest";
const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", joined: [] as unknown[], projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map(), mode: { kind: "view" } } };
vi.mock("../app", () => app);
const signedIn = vi.hoisted(() => ({ person: null as { user_id: string; name: string } | null }));
vi.mock("../signin", async (real) => ({ ...(await real<typeof import("../signin")>()), signedInPerson: () => signedIn.person }));
vi.mock("./liveView", () => ({ openLive: vi.fn(), liveCook: () => null, liveView: () => null }));
vi.mock("./promptRail", () => ({ promptRail: () => ({ el: document.createElement("div"), update: () => {}, layout: () => {}, back: () => {} }) }));
beforeAll(async () => { await import("./threadTestHelpers"); }, 60_000);
afterEach(async () => {
  app.state.status.clear(); app.state.projects = []; signedIn.person = null;
  (await import("../chat")).chat.threads.delete("p");
});

const project = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const lead = { name: "AD", role: "sous" as const, backend: "claude", state: "busy", active: null };
const asked = { type: "sent", id: "a", at: 1, text: "Fix the login page", to: "p", label: "AD" };
const answer = (text: string) => ({ type: "reply", id: "a", at: 2, file: "a.md", seq: null, is_final: true, text });
const toBot = (alias: string) => ({ type: "bot", id: "a", at: 1, alias, role: "me", from: "me", text: `@${alias} is it live` });
const fromBot = (alias: string, text: string, from = alias) => ({ type: "bot", id: "a", at: 2, alias, role: "bot", from, text });

/** Whether the answer in a thread of `events` is gray. */
async function gray(...events: unknown[]) {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  app.state.projects = [project];
  app.state.status.set("p", { kitchen_id: "k", agents: [lead] });
  chat.threads.set("p", events as never);
  const msg = chatView(project).querySelector('[data-msg="a#0"]')!;
  expect(msg.classList.contains("under-ask")).toBe(true);
  return !msg.classList.contains("needs-person");
}

it.each([
  ["a question its agent didn't mark", "The fix is ready. Shall I merge it?", false],
  ["one that @-mentions everyone, the viewer too", "Merged. @all-people, the page is live.", false],
  ["an ordinary answer", "Merged the fix. Tests pass.", true],
  ["a question in code", "Added the `ready?` check.", true],
  ["a question in a quote", "> Shall I merge it?\n\nMerged.", true],
  ["a mention of someone else", "Merged. @Wren has the next one.", true],
  ["a mention in code", "Added `@all-people` to the list.", true],
  ["a question reply review found routine", "<!-- yoke:quiet -->\nAll done. Anything else?", true],
  ["a mention in what reply review found routine", "<!-- yoke:quiet -->\nMerged. @all-people, the page is live.", true],
])("an agent's answer: %s", async (_, text, isGray) => {
  expect(await gray(asked, answer(text))).toBe(isGray);
});

it("keeps a Plow chat's reply in the normal colour, and Help's ordinary answer gray", async () => {
  expect(await gray(toBot("grok"), fromBot("grok", "It went live at noon."))).toBe(false);
  expect(await gray(toBot("help"), fromBot("help", "Open Settings, then Rooms."))).toBe(true);
});

it("draws an Owner's own agent as it does the project's agents", async () => {
  const finch = (text: string) => gray(toBot("finch"), fromBot("finch", text, "finch (Dana's agent)"));
  expect(await finch("Merged the fix. Tests pass.")).toBe(true);
  expect(await finch("The fix is ready. Shall I merge it?")).toBe(false);
});

it("colours an answer by the viewer's name as it is at each draw", async () => {
  const text = "Merged. @Wren, the page is live.";
  signedIn.person = { user_id: "u1", name: "Ana" };
  expect(await gray(asked, answer(text))).toBe(true);
  signedIn.person = { user_id: "u1", name: "Wren" };
  expect(await gray(asked, answer(text))).toBe(false);
});

it("keeps an answer that names the viewer in full in the normal colour, where someone shares their first name", async () => {
  signedIn.person = { user_id: "u1", name: "Wren Ito" };
  const members = [{ id: "m1", name: "Wren Cole", admitted: true, role: "viewer" }];
  app.call.mockImplementation((async (cmd: string) => (cmd === "room_view" ? { online: true, members, held: [] } : cmd === "host_name" ? "Wren Ito" : null)) as never);
  Object.assign(app.state, { relayUp: true });
  try {
    // The first draws ask who is in the project; the answers draw again.
    for (let i = 0; i < 3; i++) {
      await gray(asked, answer("Merged."));
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(await gray(asked, answer("Merged. @Wren Ito, the page is live."))).toBe(false);
    expect(await gray(asked, answer("Merged. @Wren Cole has the next one."))).toBe(true);
  } finally {
    app.call.mockImplementation(async () => null);
    Object.assign(app.state, { relayUp: false });
  }
});
