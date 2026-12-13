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


it("ships Medium and persists a Very high merge threshold on reload", async () => {
 let threshold: string | undefined;
 const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
  if (cmd === "get_settings") return { bots: { aliases: {} }, tools: {}, guidelines: "", instructions: "", risk_levels: { low: "Low", medium: "Medium", high: "High", very_high: "Very high", ...(threshold ? { ask_before_merging_at: threshold } : {}) } };
  if (cmd === "set_risk_levels") threshold=(args!.definitions as {ask_before_merging_at:string}).ask_before_merging_at;
  if (cmd === "accounts_list") return [];
  return null;
 });
 const el=settingsView(call as never, () => {});document.body.append(el);
 await vi.waitFor(() => expect(el.querySelector('select[aria-label="Ask before merging at"]')).not.toBeNull());
 const select=el.querySelector<HTMLSelectElement>('select[aria-label="Ask before merging at"]')!;
 expect(select.value).toBe("medium");
 expect([...select.options].map(o=>o.textContent)).toEqual(["Low","Medium","High","Very high"]);
 select.value="very-high";select.dispatchEvent(new Event("change"));
 el.querySelector<HTMLButtonElement>('.save-risk-levels')!.click();
 await vi.waitFor(()=>expect(threshold).toBe("very-high"));
 closeSettings();el.remove();
 const fresh=settingsView(call as never,()=>{});document.body.append(fresh);
 await vi.waitFor(()=>expect(fresh.querySelector<HTMLSelectElement>('select[aria-label="Ask before merging at"]')?.value).toBe("very-high"));
});
