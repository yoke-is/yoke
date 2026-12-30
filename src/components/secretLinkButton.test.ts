// @vitest-environment happy-dom
import { Check, Link } from "lucide";
import { expect, it, vi } from "vitest";
import { maskUrl } from "./icons";

vi.mock("../app", () => ({ render: vi.fn(), state: { role: "host", joined: [{ room: "joined" }] } }));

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

  expect(state.joined).toHaveLength(1);
  state.joined[0].room = "project";
  expect(secretLinkButton("project", read)).toBeNull();
  control.click();
  expect(read).not.toHaveBeenCalled();

  state.joined[0].room = "joined";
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

it("keeps a picture saved as bare data out of the shared text", async () => {
  const { state } = await import("../app");
  state.role = "host";
  state.joined[0].room = "joined";
  const { registerSecretItemPublisher, secretLinkButton } = await import("./secretLinkButton");
  const open = vi.fn();
  registerSecretItemPublisher({ canShare: () => true, open });
  const text = "Before\r\n  data:image/png;base64,QUFB\r\nDATA:IMAGE/svg+xml;base64,QUFB\nAfter";
  secretLinkButton("project", () => ({ kind: "message", id: "m", title: "M", text }))!.click();
  expect(open.mock.calls[0][0].text).toBe("Before\r\n[Image: image]\r\n[Image: image]\nAfter");
});

it("shows a green check for a few seconds once the publisher copied the link", async () => {
  vi.useFakeTimers();
  try {
    const { state } = await import("../app");
    state.role = "host";
    state.joined[0].room = "joined";
    const { registerSecretItemPublisher, secretLinkButton } = await import("./secretLinkButton");
    const { LINK_COPIED_MS } = await import("./copyButton");
    const copied: boolean[] = [];
    registerSecretItemPublisher({ canShare: () => true, open: () => Promise.resolve(copied.shift() ?? false) });
    const control = secretLinkButton("project", () => ({ kind: "message", id: "m", title: "M", text: "M" }), "secret-link-button", "styled")!;
    expect(document.documentElement.style.getPropertyValue("--secret-link-copied-icon")).toBe(maskUrl(Check));

    copied.push(false);
    control.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(control.classList.contains("copied")).toBe(false);

    copied.push(true);
    control.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(control.classList.contains("copied")).toBe(true);
    expect([control.getAttribute("aria-label"), control.dataset.tip]).toEqual(["Link copied", "Link copied"]);
    await vi.advanceTimersByTimeAsync(LINK_COPIED_MS - 1);
    expect(control.classList.contains("copied")).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(control.classList.contains("copied")).toBe(false);
    expect([control.getAttribute("aria-label"), control.dataset.tip]).toEqual(["Secret link", "Secret link"]);
  } finally {
    vi.useRealTimers();
  }
});
