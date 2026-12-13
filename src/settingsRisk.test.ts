// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
vi.mock("./app", () => ({ call: vi.fn(), render: vi.fn(), state: { projects: [] } }));
import { closeSettings, settingsView } from "./settings";
afterEach(() => { closeSettings(); document.body.replaceChildren(); });
it("edits all four saved risk definitions and restores them on a fresh Settings view", async () => {
 let saved = { low: "Wording", medium: "Visible features", high: "Migrations", very_high: "Real money" };
 const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
  if (cmd === "get_settings") return { bots: { aliases: {} }, tools: {}, guidelines: "", instructions: "", risk_levels: { ...saved } };
  if (cmd === "set_risk_levels") saved = { ...(args!.definitions as typeof saved) };
  if (cmd === "accounts_list") return [];
  return null;
 });
 const el = settingsView(call as never, () => {}); document.body.append(el);
 await vi.waitFor(() => expect(el.querySelector('textarea[name="risk-low"]')).not.toBeNull());
 for (const [key, value] of Object.entries(saved)) {
  const input = el.querySelector<HTMLTextAreaElement>(`textarea[name="risk-${key}"]`)!;
  expect(input.value).toBe(value); input.value = value + " edited";
 }
 el.querySelector<HTMLButtonElement>('button.save-risk-levels')!.click();
 await vi.waitFor(() => expect(saved.low).toBe("Wording edited"));
 closeSettings();el.remove();
 const reopened=settingsView(call as never, () => {});document.body.append(reopened);
 await vi.waitFor(() => expect(reopened.querySelector<HTMLTextAreaElement>('textarea[name="risk-very_high"]')?.value).toBe("Real money edited"));
});

it("keeps typed definitions and permits retry after a rejected save", async () => {
 const call = vi.fn(async (cmd: string) => {
  if (cmd === "get_settings") return { bots: { aliases: {} }, tools: {}, guidelines: "", instructions: "", risk_levels: { low: "Low", medium: "Medium", high: "High", very_high: "Very high" }, risk_levels_error: "Showing defaults; save to repair." };
  if (cmd === "set_risk_levels") throw { message: "Definition needs text." };
  if (cmd === "accounts_list") return [];
  return null;
 });
 const el = settingsView(call as never, () => {}); document.body.append(el);
 await vi.waitFor(() => expect(el.textContent).toContain("Showing defaults"));
 const input=el.querySelector<HTMLTextAreaElement>('textarea[name="risk-low"]')!; input.value="";
 el.querySelector<HTMLButtonElement>('button.save-risk-levels')!.click();
 await vi.waitFor(() => expect(el.textContent).toContain("Definition needs text."));
 expect(input.value).toBe("");
 expect(el.querySelector<HTMLButtonElement>('button.save-risk-levels')!.disabled).toBe(false);
});
