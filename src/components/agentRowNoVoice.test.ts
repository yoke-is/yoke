// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

// Read-aloud lives in the message box, not on agents: an open row and its ⋯ menu have none of it.
vi.mock("../agentOpen", async () => ({ ...(await vi.importActual<typeof import("../agentOpen")>("../agentOpen")), isOpen: () => true }));

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, subtitle: "the app" };
// app has a voice and a speed of its own, which its row used to show.
const saved = { voices: { system: { default: "sam", agents: { "p/app": "dan" } } }, speed: { agents: { "p/app": 1.25 } } };
const mac = [{ id: "dan", name: "Daniel", language: "en-GB", quality: "default", gender: "male" }];
const call = vi.fn(async (cmd: string) => (cmd === "tts_voices" ? mac : cmd === "voices_get" ? saved : null) as unknown);
const app = {
  call,
  render: vi.fn(),
  showNotice: vi.fn(),
  select: vi.fn(),
  setMode: vi.fn(),
  loadProjects: vi.fn(),
  removeProject: vi.fn(),
  state: {
    role: "host",
    projects: [p] as unknown[],
    selected: "p",
    view: "chat",
    mode: { kind: "view" },
    loadError: null,
    status: new Map([["p", { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "idle", active: null }, { name: "app", role: "eng", state: "idle", active: null, backend: "claude" }] }]]),
  },
};
vi.mock("../app", () => app);
afterEach(async () => (await import("./agentPreview")).stopPreviews());

const rowOf = (name: string) => [...document.querySelectorAll("li.agent")].find((li) => li.querySelector(".name")?.textContent?.includes(name)) as HTMLElement | undefined;

it("keeps voices out of an open agent's row and its ⋯ menu, and gives the Concierge no menu", async () => {
  const { agentsPanel } = await import("./agentsPanel");
  const voices = await import("../voices");
  voices.setVoicePreview(() => {});
  await voices.ensureVoices();
  const draw = () => document.body.replaceChildren(agentsPanel(p as never));
  draw();
  const appRow = rowOf("app")!;
  const concierge = rowOf("Concierge")!;
  expect(appRow).toBeTruthy();
  expect(concierge).toBeTruthy();
  expect(appRow.querySelector(".voice-line")).toBeNull();
  expect(concierge.querySelector(".more-btn")).toBeNull();
  appRow.querySelector<HTMLButtonElement>(".more-btn")!.click();
  draw();
  const menu = document.querySelector(".agent-menu")!;
  expect([...menu.querySelectorAll("[role=menuitem]")].map((i) => i.textContent)).toContain("Instructions");
  expect(menu.textContent).not.toMatch(/Read aloud|Voice|Speed/);
});
