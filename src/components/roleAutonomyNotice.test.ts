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
  app.call.mockImplementation(async () => ({ risk_levels: { low: "a", medium: "b", high: "c", very_high: "d", autonomy }, ...extra }));

beforeEach(() => { localStorage.clear(); resetRoleAutonomyNotice(); vi.clearAllMocks(); });

it("at YOLO says once, after an update, whose requests wait now", async () => {
  saved("yolo");
  await tellRoleAutonomyAfterUpdate();
  expect(roleAutonomyNotice(true)).toBeNull();
  expect(localStorage.getItem(ROLE_AUTONOMY_KEY)).toBeNull();
  const card = roleAutonomyNotice(false)!;
  expect(card.textContent).toContain("Team leads' and Collaborators' now wait for your Approve");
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
  expect(text).toContain("now wait for you too: app (Chef), rev (Site).");
  expect(text).not.toContain("At YOLO, Owners' requests");
});

it("stays away, and isn't marked as shown, where nothing changed or the level can't be read", async () => {
  for (const [level, extra] of [["senior", {}], [null, { agents_held_from_yolo: [] }], ["yolo", { risk_levels_error: "Unreadable." }]] as const) {
    saved(level, extra);
    await tellRoleAutonomyAfterUpdate();
    expect(roleAutonomyNotice(false)).toBeNull();
  }
  expect(localStorage.getItem(ROLE_AUTONOMY_KEY)).toBeNull();
});
