// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), setMode: vi.fn() }));
vi.mock("../app", () => app);
const settings = vi.hoisted(() => ({ focusSettingsSection: vi.fn() }));
vi.mock("../settings", () => settings);

import { ROLE_AUTONOMY_KEY, resetRoleAutonomyNotice, roleAutonomyNotice, tellRoleAutonomyAfterUpdate } from "./roleAutonomyNotice";

const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), clear: () => store.clear() });

const saved = (autonomy: string | null, extra: Record<string, unknown> = {}) =>
  app.call.mockImplementation(async () => ({ risk_levels: { low: "a", medium: "b", high: "c", very_high: "d", autonomy }, people_invited: true, ...extra }));

beforeEach(() => { localStorage.clear(); resetRoleAutonomyNotice(); vi.clearAllMocks(); });

it("at YOLO says once, after an update, whose requests wait now", async () => {
  saved("yolo");
  await tellRoleAutonomyAfterUpdate();
  expect(roleAutonomyNotice(true)).toBeNull();
  expect(localStorage.getItem(ROLE_AUTONOMY_KEY)).toBeNull();
  const card = roleAutonomyNotice(false)!;
  expect(card.textContent).toContain("Team leads' and Collaborators' wait for your Approve");
  expect(card.textContent).not.toContain("agents you set to YOLO");
  [...card.querySelectorAll("button")].find((b) => b.textContent === "Open Autonomy settings")!.click();
  expect(settings.focusSettingsSection).toHaveBeenCalledWith("Autonomy");
  expect(roleAutonomyNotice(false)).toBeNull();
  resetRoleAutonomyNotice();
  await tellRoleAutonomyAfterUpdate();
  expect(roleAutonomyNotice(false)).toBeNull();
});

it("names the agents at YOLO whose owner's own level is lower", async () => {
  saved("teammate", { agents_held_from_yolo: ["app (Chef)", "rev (Site)"] });
  await tellRoleAutonomyAfterUpdate();
  const text = roleAutonomyNotice(false)!.textContent;
  expect(text).toContain("wait for you too: app (Chef), rev (Site).");
  expect(text).not.toContain("At YOLO, Owners' requests");
});

const merging = "A PR someone you invited asks for can merge without asking you";
it("below YOLO says that invited people's PRs can merge, unless that is off", async () => {
  saved("senior");
  await tellRoleAutonomyAfterUpdate();
  const text = roleAutonomyNotice(false)!.textContent;
  expect(text).toContain(merging);
  expect(text).not.toContain("YOLO");
  localStorage.clear(); resetRoleAutonomyNotice();
  saved("yolo", { risk_levels: { autonomy: "yolo", owner_merges: false } });
  await tellRoleAutonomyAfterUpdate();
  expect(roleAutonomyNotice(false)!.textContent).not.toContain(merging);
});

it("stays away, and isn't marked as shown, with no one invited, nothing to say, or an unreadable level", async () => {
  for (const [level, extra] of [
    ["yolo", { people_invited: false }],
    ["intern", { risk_levels: { autonomy: "intern", ask_before_merging_at: "medium" } }],
    ["yolo", { risk_levels_error: "Unreadable." }],
  ] as const) {
    saved(level, extra);
    await tellRoleAutonomyAfterUpdate();
    expect(roleAutonomyNotice(false)).toBeNull();
  }
  expect(localStorage.getItem(ROLE_AUTONOMY_KEY)).toBeNull();
});
