// @vitest-environment happy-dom
import { onUsed } from "../called";
import { beforeEach, expect, it, vi } from "vitest";

const { call, refreshProject } = vi.hoisted(() => ({ call: vi.fn(), refreshProject: vi.fn(async () => {}) }));
vi.mock("../app", () => ({ call, refreshProject, showNotice: vi.fn() }));
import { autonomyForm } from "./autonomyDialog";

const p = { id: "p", name: "Yoke" } as never;
const flush = () => new Promise((r) => setTimeout(r, 0));
const view = (chosen: string | null, version = 0) => ({ level: chosen ?? "teammate", chosen, follows: "teammate", approves: [], version });

async function open(saved: ReturnType<typeof view>) {
  call.mockImplementation(async (cmd: string, a: { setting?: { level?: string } }) =>
    cmd === "agent_autonomy" ? saved : cmd === "agent_autonomy_set" ? view(a.setting?.level ?? null, saved.version + 1) : null);
  const form = autonomyForm(p, "app", "Builder") as HTMLFormElement;
  document.body.replaceChildren(form);
  const level = form.querySelector<HTMLInputElement>('input[name="level"]')!;
  expect(level.disabled).toBe(true);
  await flush();
  const follow = form.querySelector<HTMLInputElement>('input[name="follow"]')!;
  return {
    form, level, follow,
    slide: (at: string) => { level.value = at; level.dispatchEvent(new Event("input")); },
    save: async () => { form.dispatchEvent(new Event("submit", { cancelable: true })); await flush(); },
  };
}
const saved = () => call.mock.calls.filter(([cmd]) => cmd === "agent_autonomy_set").map(([, a]) => a);

beforeEach(() => { call.mockReset(); refreshProject.mockClear(); });

it("starts at the level from Settings, and sliding gives only this agent a level of its own", async () => {
  const { form, level, follow, slide, save } = await open(view(null));
  expect([level.value, level.disabled, follow.checked, form.querySelector(".follow-settings")?.textContent]).toEqual(["2", false, true, "Follow Settings (Teammate)"]);
  const counted: string[] = [];
  onUsed((f) => counted.push(f));
  slide("3");
  expect([follow.checked, level.getAttribute("aria-valuetext"), level.style.getPropertyValue("--at"), form.querySelector(".autonomy-level")?.textContent]).toEqual([false, "Senior", "0.75", "Senior"]);
  await save();
  expect(saved()).toEqual([{ id: "p", cook: "app", setting: { level: "senior" }, responsible: false, expect: 0 }]);
  expect(refreshProject).toHaveBeenCalledWith("p");
  await save();
  expect(counted, "saving the same again changes nothing").toEqual(["autonomy_changed"]);
});

it("asks for the owner's tick at YOLO", async () => {
  const { form, slide } = await open(view(null));
  const note = form.querySelector<HTMLElement>(".yolo-note")!;
  expect(note.hidden).toBe(true);
  slide("4");
  expect(note.hidden).toBe(false);
});

it("ticking Follow Settings goes back to its level and saves none of the agent's own", async () => {
  const { level, follow, save } = await open(view("intern", 1));
  expect([level.value, follow.checked]).toEqual(["0", false]);
  follow.checked = true;
  follow.dispatchEvent(new Event("change"));
  expect(level.value).toBe("2");
  await save();
  expect(saved()).toEqual([{ id: "p", cook: "app", setting: {}, responsible: false, expect: 1 }]);
});

it("moves the handle and its fill together after Undo and a refused save", async () => {
  const { form, level, slide, save } = await open(view("senior", 1));
  const at = () => [level.value, level.style.getPropertyValue("--at")];
  expect(at()).toEqual(["3", "0.75"]);
  call.mockImplementation(async () => view("intern", 2));
  [...form.querySelectorAll("button")].find((b) => b.textContent === "Undo last change")!.click();
  await flush();
  expect(at()).toEqual(["0", "0"]);
  slide("3");
  call.mockImplementation(async (cmd: string) => {
    if (cmd === "agent_autonomy_set") throw { kind: "refused", message: "Changed since you opened it." };
    return view("apprentice", 3);
  });
  refreshProject.mockClear();
  await save();
  expect(at()).toEqual(["1", "0.25"]);
  // The level saved now reaches the live view's header too.
  expect(refreshProject).toHaveBeenCalledWith("p");
});
