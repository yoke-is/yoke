// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), setMode: vi.fn() }));
vi.mock("../app", () => app);
const settings = vi.hoisted(() => ({ focusSettingsSection: vi.fn() }));
vi.mock("../settings", () => settings);

import { untouchedAutonomy } from "../autonomyLogic";
import { AUTONOMY_REVIEW_KEY, autonomyReviewCard, resetAutonomyReview, reviewAutonomyAfterUpdate } from "./autonomyReview";

const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), clear: () => store.clear() });

const DEFINITIONS = { low: "Copy", medium: "Features", high: "Data", very_high: "Loss" };
function saved(risk_levels: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  app.call.mockImplementation(async (cmd: string) => (cmd === "get_settings" ? { risk_levels: { ...DEFINITIONS, ...risk_levels }, ...extra } : null));
}

beforeEach(() => { localStorage.clear(); resetAutonomyReview(); vi.clearAllMocks(); });
afterEach(() => document.body.replaceChildren());

it("treats only a policy nobody chose as untouched", () => {
  expect(untouchedAutonomy({ ...DEFINITIONS })).toBe(true);
  expect(untouchedAutonomy({ ...DEFINITIONS, ask_before_merging_at: "medium" })).toBe(true);
  expect(untouchedAutonomy({ ...DEFINITIONS, autonomy: "teammate", ask_before_merging_at: "medium" })).toBe(false);
  expect(untouchedAutonomy({ ...DEFINITIONS, ask_before_merging_at: "very-high" })).toBe(false);
  expect(untouchedAutonomy({ ...DEFINITIONS, ask_before_acting_at: "high" })).toBe(false);
  expect(untouchedAutonomy({ ...DEFINITIONS, automatic_deploys: false })).toBe(false);
});

it("after an update on the untouched default, shows the card once and opens Settings → Autonomy", async () => {
  saved({ ask_before_merging_at: "medium" });
  await reviewAutonomyAfterUpdate();
  expect(autonomyReviewCard(true)).toBeNull();
  expect(localStorage.getItem(AUTONOMY_REVIEW_KEY)).toBeNull();

  const card = autonomyReviewCard(false)!;
  document.body.append(card);
  expect(card.getAttribute("aria-label")).toBe("Review your autonomy level");
  expect(card.textContent).toContain("You're on Teammate, the default");
  expect(localStorage.getItem(AUTONOMY_REVIEW_KEY)).not.toBeNull();

  [...card.querySelectorAll("button")].find((b) => b.textContent === "Open Autonomy settings")!.click();
  expect(app.setMode).toHaveBeenCalledWith({ kind: "settings" });
  expect(settings.focusSettingsSection).toHaveBeenCalledWith("Autonomy");
  expect(autonomyReviewCard(false)).toBeNull();

  resetAutonomyReview();
  await reviewAutonomyAfterUpdate();
  expect(autonomyReviewCard(false)).toBeNull();
  expect(app.call).toHaveBeenCalledTimes(1);
});

it("closing the card also dismisses it for good", async () => {
  saved({});
  await reviewAutonomyAfterUpdate();
  const card = autonomyReviewCard(false)!;
  card.querySelector<HTMLButtonElement>("button")!.click();
  expect(autonomyReviewCard(false)).toBeNull();
  resetAutonomyReview();
  await reviewAutonomyAfterUpdate();
  expect(autonomyReviewCard(false)).toBeNull();
});

it("stays away for a host who chose a level, has overrides, or whose policy can't be read", async () => {
  for (const [levels, extra] of [
    [{ autonomy: "teammate", ask_before_merging_at: "medium" }, {}],
    [{ ask_before_merging_at: "high" }, {}],
    [{ ask_before_acting_at: "very-high" }, {}],
    [{}, { risk_levels_error: "Saved risk levels could not be read." }],
  ] as const) {
    resetAutonomyReview();
    saved(levels, extra);
    await reviewAutonomyAfterUpdate();
    expect(autonomyReviewCard(false)).toBeNull();
  }
  expect(localStorage.getItem(AUTONOMY_REVIEW_KEY)).toBeNull();
});
