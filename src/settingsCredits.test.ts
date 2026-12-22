// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
vi.mock("./app", () => ({ call: vi.fn(), render: vi.fn(), state: { projects: [] } }));
import { closeSettings, settingsView } from "./settings";
afterEach(() => { closeSettings(); document.body.replaceChildren(); });

function open(ai: Record<string, unknown>) {
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "get_settings") return { bots: { aliases: {} }, tools: {}, guidelines: "", instructions: "", risk_levels: { low: "a", medium: "b", high: "c", very_high: "d" } };
    if (cmd === "accounts_list") return [];
    if (cmd === "ai_status") return { enabled: true, units_per_credit: 1_000_000, ...ai };
    return null;
  });
  const el = settingsView(call as never);
  document.body.append(el);
  return el;
}
const headings = (el: HTMLElement) => [...el.querySelectorAll(".settings-content > section h2")].map((h) => h.textContent);

it("names a Credits section right after Autonomy, in the section list too, with the balance first", async () => {
  const el = open({ active: true, balance_units: 100_000_000, problem: null });
  await vi.waitFor(() => expect(el.querySelector('[aria-label="Credit balance"]')?.textContent).toBe("100 credits"));
  expect(headings(el).slice(0, 2)).toEqual(["Autonomy", "Credits"]);
  expect([...el.querySelectorAll(".settings-nav button")].map((b) => b.textContent)).toContain("Credits");
  const credits = el.querySelector<HTMLElement>('section[aria-label="Credits"]')!;
  expect(credits.querySelector("h2 + *")?.getAttribute("aria-label")).toBe("Credit balance");
  expect(credits.querySelector('input[aria-label="AI Enabled"]')).not.toBeNull();
});

it("says plainly why the balance is unavailable when signed out", async () => {
  const el = open({ active: false, balance_units: null, problem: "Sign up or log in to Yoke to see your credits." });
  await vi.waitFor(() => expect(el.querySelector('section[aria-label="Credits"]')?.textContent).toContain("Sign up or log in to Yoke to see your credits."));
  expect(el.querySelector('[aria-label="Credit balance"]')?.textContent).toBe("Credit balance unavailable");
});

it("keeps Memory's consent, costs, gating and retention facts available under More", async () => {
  const el = open({ active: true, balance_units: 100_000_000, problem: null });
  await vi.waitFor(() => expect(el.querySelector('[aria-label="Credit balance"]')?.textContent).toBe("100 credits"));
  const memory = [...el.querySelectorAll(".settings-content > section")].find(s => s.querySelector("h2")?.textContent === "Memory")!;
  const details = memory.querySelector<HTMLDetailsElement>("details")!;
  expect(details).not.toBeNull();
  expect(details.open).toBe(false);
  for (const fact of ["Sparkle (sparkle.ai)", "tickets and reports", "only when someone opens Memory", "Library text only when the host chooses", "turn a project on here", "AI Enabled is on", "Both use Yoke credits", "3 credits per minute", "Without credits, nothing is sent", "keeps what it's sent"])
    expect(details.textContent).toContain(fact);
  expect(details.textContent).not.toContain("your own account");
});
