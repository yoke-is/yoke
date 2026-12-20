// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { taskPeoplePicker } from "./taskPeoplePicker";

afterEach(() => document.body.replaceChildren());

function setup(names: string[] = ["Sam Ortiz", "Bo Chen"]) {
  const pick = vi.fn();
  const root = taskPeoplePicker({
    key: "consulted:test", label: "Consulted", inputClass: "consulted-pick", names: [],
    choices: names.map((name, i) => ({ name, group: i ? "Agents" : "People", pick: () => pick(name) })),
  });
  document.body.append(root);
  const input = root.querySelector<HTMLInputElement>("input")!;
  input.focus();
  input.click();
  const type = (text: string) => {
    input.value = text;
    input.dispatchEvent(new Event("input"));
  };
  const press = (key: string) => input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  return { root, input, pick, type, press };
}

it("requires a choice on an empty draft and highlights the lone match in typed text", () => {
  const { root, pick, press, type } = setup(["Sam Ortiz"]);
  press("Enter");
  expect(pick).not.toHaveBeenCalled();
  type("sam");
  expect(root.querySelector('[role="option"]')?.getAttribute("aria-selected")).toBe("true");
  press("Enter");
  expect(pick).toHaveBeenCalledExactlyOnceWith("Sam Ortiz");
});

it("navigates across groups and closes suggestions on Escape or blur", async () => {
  const { root, input, pick, press, type } = setup();
  expect([...root.querySelectorAll('[role="group"]')].map(group => [
    group.getAttribute("aria-label"), group.querySelector('[role="option"]')?.textContent,
  ])).toEqual([["People", "Sam Ortiz"], ["Agents", "Bo Chen"]]);
  press("ArrowUp");
  expect(root.querySelector('[aria-selected="true"]')?.textContent).toBe("Bo Chen");
  press("ArrowDown");
  expect(root.querySelector('[aria-selected="true"]')?.textContent).toBe("Sam Ortiz");
  const outside = vi.fn();
  root.addEventListener("keydown", outside);
  press("Escape");
  expect(input.getAttribute("aria-expanded")).toBe("false");
  expect(outside).not.toHaveBeenCalled();
  type("zzz");
  await Promise.resolve();
  expect(root.querySelector('[role="status"]')?.textContent).toBe("No matches");
  input.blur();
  await Promise.resolve();
  expect(input.getAttribute("aria-expanded")).toBe("false");
  expect(pick).not.toHaveBeenCalled();
});
