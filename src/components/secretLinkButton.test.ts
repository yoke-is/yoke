// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

vi.mock("../app", () => ({ state: { role: "host" } }));

it("opens only the selected item when its host publisher is available", async () => {
  const { state } = await import("../app");
  const { registerSecretItemPublisher, secretLinkButton } = await import("./secretLinkButton");
  const item = { kind: "task" as const, id: "task", title: "Task", text: "Selected task\n\n![Sketch](data:image/png;base64,QUFB)" };
  const read = vi.fn(() => item);
  expect(secretLinkButton("project", read)).toBeNull();
  expect(read).not.toHaveBeenCalled();

  let allowed = true;
  const open = vi.fn();
  registerSecretItemPublisher({ canShare: (project) => allowed && project === "project", open });
  expect(secretLinkButton("another-project", read)).toBeNull();
  const control = secretLinkButton("project", read)!;
  expect(control.getAttribute("aria-label")).toBe("Secret link");
  expect(read).not.toHaveBeenCalled();

  state.role = "guest";
  expect(secretLinkButton("project", read)).toBeNull();
  control.click();
  state.role = "host";
  allowed = false;
  control.click();
  expect(read).not.toHaveBeenCalled();

  allowed = true;
  control.click();
  expect(read).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledExactlyOnceWith({ ...item, text: "Selected task\n\n[Image: Sketch]", project: "project" }, control);
});
