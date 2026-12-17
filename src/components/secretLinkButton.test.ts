// @vitest-environment happy-dom
import { Link } from "lucide";
import { expect, it, vi } from "vitest";
import { maskUrl } from "./icons";

vi.mock("../app", () => ({ render: vi.fn(), state: { role: "host", joined: { room: "joined" } } }));

it("opens only the selected item when its host publisher is available", async () => {
  const { render, state } = await import("../app");
  const { registerSecretItemPublisher, secretLinkButton } = await import("./secretLinkButton");
  const item = { kind: "task" as const, id: "task", title: "Task", text: "Selected task\n\n![Sketch](data:image/png;base64,QUFB)" };
  const read = vi.fn(() => item);
  expect(secretLinkButton("project", read)).toBeNull();
  expect(read).not.toHaveBeenCalled();

  let allowed = true;
  const open = vi.fn();
  registerSecretItemPublisher({ canShare: (project) => allowed && project === "project", open });
  expect(render).toHaveBeenCalledOnce();
  expect(secretLinkButton("another-project", read)).toBeNull();
  const control = secretLinkButton("project", read)!;
  expect(control.getAttribute("aria-label")).toBe("Secret link");
  expect([control.title, control.dataset.tip]).toEqual(["Secret link", undefined]);
  const styled = secretLinkButton("project", read, "secret-link-button", "styled")!;
  expect([styled.getAttribute("aria-label"), styled.title, styled.dataset.tip]).toEqual(["Secret link", "", "Secret link"]);
  expect(document.documentElement.style.getPropertyValue("--secret-link-icon")).toBe(maskUrl(Link));
  expect(read).not.toHaveBeenCalled();

  expect(state.joined).not.toBeNull();
  state.joined!.room = "project";
  expect(secretLinkButton("project", read)).toBeNull();
  control.click();
  expect(read).not.toHaveBeenCalled();

  state.joined!.room = "joined";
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
