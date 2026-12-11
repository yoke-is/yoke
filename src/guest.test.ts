// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), state: { role: "guest", joined: null as unknown, status: new Map() } }));
vi.mock("./app", () => app);
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const { guestBanner, welcome } = await import("./guest");

const view = (over: object) => ({ room: "r", member: "m1", name: "Sam", connected: true, host_online: false, admitted: false, removed: false, problem: null, omitted_beads: 0, outbox: [], ...over });

describe("guest banner", () => {
  it("tells a guest waiting for Admit so, not that the host is offline", () => {
    // Before Admit the relay forwards nothing from the host, presence included.
    app.state.joined = view({ admitted: false, host_online: false });
    expect(guestBanner()?.textContent).toContain("Waiting for the host to let you in");
    app.state.joined = view({ admitted: true, host_online: false });
    expect(guestBanner()?.textContent).toContain("Host offline");
    app.state.joined = view({ admitted: true, host_online: true });
    expect(guestBanner()).toBeNull();
  });
});

describe("welcome", () => {
  it("keeps what was typed across renders", () => {
    const first = welcome(() => {});
    first.querySelector<HTMLInputElement>("input[name=name]")!.value = "Sam";
    const again = welcome(() => {});
    expect(again.querySelector<HTMLInputElement>("input[name=name]")!.value).toBe("Sam");
  });
});

describe("keepingFocus", () => {
  it("gives focus and caret back to a field moved by a render", async () => {
    const { keepingFocus } = await import("./dom");
    const input = document.createElement("input");
    input.value = "Sam Smith";
    const a = document.createElement("div");
    const b = document.createElement("div");
    document.body.append(a, b);
    a.append(input);
    input.focus();
    input.setSelectionRange(3, 3);
    keepingFocus(() => b.replaceChildren(input));
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([3, 3]);
  });
});
