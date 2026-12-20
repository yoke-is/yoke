// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { linearForm } from "./linearDialog";

const { call } = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("../app", () => ({ call }));
const p = { id: "local", name: "Example", folder: "/repo", kitchen: { host: "local", name: "example" } };
const team = { team_id: "t", team: "Product", key: "PR", project_id: null, project: null };
const match = { ...team, project_id: "one", project: "EXAMPLE" };
const changed = vi.fn();
beforeEach(() => {
  call.mockReset();
  changed.mockReset();
});
function setup() {
  const form = linearForm(p, changed);
  const input = form.querySelector("input")!;
  const select = form.querySelector("select")!;
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const enter = (value: string) => {
    input.value = value;
    input.dispatchEvent(new Event("input"));
  };
  const send = async () => {
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await Promise.resolve();
  };
  return { form, input, select, submit, enter, send };
}

it.each([0, 1])("offers a unique project at index %i but waits for confirmation before linking", async (index) => {
  const { input, select, submit, enter, send } = setup();
  expect(input.type).toBe("password");
  expect(submit.disabled).toBe(true);
  call.mockResolvedValueOnce(index ? [team, match] : [match, team]).mockResolvedValueOnce("linear");
  enter(" sample ");
  await send();
  expect(call).toHaveBeenCalledExactlyOnceWith("linear_destinations", { id: p.id, key: "sample" });
  expect(select.value).toBe(String(index));
  expect(changed).not.toHaveBeenCalled();
  await send();
  expect(call).toHaveBeenLastCalledWith("change_task_tracker", { id: p.id, selection: { key: "sample", destination: match } });
  expect(input.value).toBe("");
  expect(changed).toHaveBeenCalledWith("linear");
});

it("never selects a whole team or an ambiguous match and forgets the choices when the key changes", async () => {
  const { select, submit, enter, send } = setup();
  call.mockResolvedValueOnce([{ ...team, team: p.name }, match, { ...match, team_id: "other" }]);
  enter("first");
  await send();
  expect(select.value).toBe("");
  expect(submit.disabled).toBe(true);
  enter("next");
  expect(select.options.length).toBe(0);
  expect(submit.textContent).toBe("Load teams and projects");
});

it("leaves the tracker alone when the key is refused", async () => {
  const { form, enter, send, submit } = setup();
  call.mockRejectedValueOnce({ message: "Check access" });
  enter("sample");
  await send();
  expect(form.textContent).toContain("Check access");
  expect(changed).not.toHaveBeenCalled();
  expect(submit.disabled).toBe(false);
});

it("can disconnect without ever reading the stored key into the form", async () => {
  const form = linearForm({ ...p, task_tracker: "linear" }, changed);
  expect(form.querySelector("input")).toBeNull();
  call.mockResolvedValueOnce("beads");
  form.dispatchEvent(new Event("submit"));
  await Promise.resolve();
  expect(call).toHaveBeenCalledExactlyOnceWith("change_task_tracker", { id: p.id, selection: null });
  expect(changed).toHaveBeenCalledWith("beads");
});
