// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.fn(async (..._a: unknown[]) => null as unknown);
const app = { call, render: vi.fn(), state: { role: "host" } };
vi.mock("../app", () => app);

import type { Availability } from "../availability";
const { availability } = await import("../availability");
const { availabilityControl } = await import("./availability");

const here = { mode: "here", automatic: false, auto_after_minutes: 10, recipient: { id: "cht_me", name: "Just you" }, pending: 0, problem: null, last_delivery: null, stopped: false };
const press = (el: Element, label: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === label)!.click();
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("Here / Away", () => {
  beforeEach(() => {
    call.mockReset();
    app.state.role = "host";
    Object.assign(availability, { value: { ...here }, busy: false, open: false, choices: null, error: null, choicesError: null, choosingAway: false });
  });

  it("names each choice for screen readers and in its tooltip, so a narrow bar can show it as an icon", () => {
    const named = [...availabilityControl()!.querySelectorAll(".availability-modes button")].map((b) => [
      b.getAttribute("aria-label"), b.querySelector(".mode-icon svg") !== null, b.getAttribute("title")?.split(":")[0],
    ]);
    expect(named).toEqual([["Here", true, "Here"], ["Away", true, "Away"]]);
  });

  it("says how Yoke answers an iMessage only while it routes them", () => {
    availability.open = true;
    const said = () => availabilityControl()!.querySelector(".availability-routing")?.textContent ?? null;
    expect(said()).toBeNull();
    availability.value = { ...here, routing: true } as Availability;
    expect(said()).toBe("When you write from iMessage, Here texts you a link to your message in Yoke, where the answer will appear, and Away texts the answer with its link. Writing in Yoke brings you back Here.");
    // With no private chat chosen, nothing is texted yet.
    availability.value = { ...here, routing: true, recipient: null } as Availability;
    expect(said()).toBe("When you write from iMessage, the answer appears in Yoke. Once you choose your private iMessage chat, Here texts you a link to your message in Yoke, and Away texts the answer with its link. Writing in Yoke brings you back Here.");
  });

  it("shows which is chosen and switches to Away", async () => {
    const el = availabilityControl()!;
    const pressed = [...el.querySelectorAll(".availability-modes button")].map((b) => [b.textContent, b.getAttribute("aria-pressed")]);
    expect(pressed).toEqual([["Here", "true"], ["Away", "false"]]);
    call.mockResolvedValueOnce({ ...here, mode: "away" });
    press(el, "Away");
    await flush();
    expect(call).toHaveBeenCalledWith("presence_set", { mode: "away" });
    expect(availability.value?.mode).toBe("away");
  });

  it("asks for the iMessage chat before Away when none is chosen, then goes Away", async () => {
    availability.value = { ...here, recipient: null } as Availability;
    call.mockImplementation(async (cmd: unknown) => {
      if (cmd === "presence_destinations") return [{ id: "cht_me", name: "Just you" }];
      if (cmd === "presence_configure") return { ...here };
      if (cmd === "presence_set") return { ...here, mode: "away" };
      return null;
    });
    press(availabilityControl()!, "Away");
    await flush();
    expect(call).not.toHaveBeenCalledWith("presence_set", expect.anything());
    press(availabilityControl()!, "Choose iMessage chat");
    await flush();
    expect(availability.open).toBe(true);
    press(availabilityControl()!, "Use Just you");
    await flush();
    await flush();
    expect(call).toHaveBeenCalledWith("presence_configure", { chat: "cht_me", autoAfterMinutes: 10 });
    expect(call).toHaveBeenLastCalledWith("presence_set", { mode: "away" });
    expect(availability.value?.mode).toBe("away");
  });

  it("marks the chosen iMessage chat rather than offering it again", () => {
    Object.assign(availability, { open: true, choices: [{ id: "cht_me", name: "Just you" }, { id: "cht_2", name: "Other" }] });
    const picks = [...availabilityControl()!.querySelectorAll(".availability-popover .btn")].map((b) => [b.textContent, (b as HTMLButtonElement).disabled]);
    expect(picks).toEqual([["Using Just you", true], ["Use Other", false]]);
  });

  it("says when it went Away by itself, when a copy needs attention, and when Stop pauses it", () => {
    availability.value = { ...here, mode: "away", automatic: true } as Availability;
    expect(availabilityControl()!.querySelector(".availability-note")?.textContent).toBe("Automatically Away");
    expect(availabilityControl()!.querySelector(".availability-note.problem")).toBeNull();
    availability.value = { ...here, mode: "away", problem: "Yoke could not confirm the iMessage copy." } as Availability;
    expect(availabilityControl()!.querySelector(".availability-note.problem")?.textContent).toBe("iMessage needs attention");
    availability.value = { ...here, mode: "away", stopped: true } as Availability;
    expect(availabilityControl()!.querySelector(".availability-note")?.textContent).toBe("iMessage paused");
  });

  it("clears a failed read once a later read succeeds, and lists chats again on each open", async () => {
    const { refreshAvailability, availabilitySettings } = await import("../availability");
    call.mockRejectedValueOnce({ kind: "failed", message: "plow is down" });
    await refreshAvailability();
    expect(availability.error).toBe("plow is down");
    call.mockResolvedValueOnce({ ...here });
    await refreshAvailability();
    expect(availability.error).toBeNull();

    call.mockRejectedValueOnce({ kind: "invalid", message: "Install and connect Plow" });
    await availabilitySettings();
    expect(availability.choices).toEqual([]);
    call.mockResolvedValueOnce({ ...here });
    await refreshAvailability();
    expect(availability.choicesError).toBe("Install and connect Plow");
    expect(availabilityControl()!.querySelector(".availability-popover .availability-error")?.textContent).toBe("Install and connect Plow");
    availability.open = false;
    call.mockResolvedValueOnce([{ id: "cht_me", name: "Just you" }]);
    await availabilitySettings();
    expect(availability.choices).toEqual([{ id: "cht_me", name: "Just you" }]);
  });

  it("redraws on a background read only when what it shows changed", async () => {
    const { refreshAvailability } = await import("../availability");
    app.render.mockClear();
    call.mockResolvedValueOnce({ ...here });
    await refreshAvailability();
    expect(app.render).not.toHaveBeenCalled();
    call.mockResolvedValueOnce({ ...here, pending: 1 });
    await refreshAvailability();
    expect(app.render).toHaveBeenCalledTimes(1);
    call.mockRejectedValueOnce({ kind: "failed", message: "plow is down" });
    await refreshAvailability();
    call.mockRejectedValueOnce({ kind: "failed", message: "plow is down" });
    await refreshAvailability();
    expect(app.render).toHaveBeenCalledTimes(2);
  });

  it("is the host's alone", () => {
    app.state.role = "guest";
    expect(availabilityControl()).toBeNull();
  });

  it("still goes Away once a chat is chosen when the settings were opened from their own button", async () => {
    availability.value = { ...here, recipient: null } as Availability;
    call.mockImplementation(async (cmd: unknown) => (cmd === "presence_destinations" ? [{ id: "cht_me", name: "Just you" }] : { ...here, mode: cmd === "presence_set" ? "away" : "here" }));
    press(availabilityControl()!, "Away");
    availabilityControl()!.querySelector<HTMLButtonElement>(".availability-settings")!.click();
    await flush();
    press(availabilityControl()!, "Use Just you");
    await flush();
    await flush();
    expect(availability.value?.mode).toBe("away");
  });

  it("opens its settings on a new account only from their own button or the note Away leaves", async () => {
    vi.resetModules();
    const { availability: fresh, refreshAvailability } = await import("../availability");
    const { availabilityControl: control } = await import("./availability");
    const shown = () => control()!.querySelector(".availability-popover") !== null;
    const notes = () => [...control()!.querySelectorAll(".availability-note")].map((n) => n.textContent);
    // What the Mac answers with no saved settings.
    call.mockImplementation(async (cmd: unknown) => (cmd === "presence_destinations" ? [] : { ...here, recipient: null }));
    expect(shown()).toBe(false);
    await refreshAvailability();
    expect([shown(), notes()]).toEqual([false, []]);
    for (const mode of ["Away", "Away"]) {
      press(control()!, mode);
      await flush();
      expect([shown(), notes()]).toEqual([false, ["Choose iMessage chat"]]);
    }
    press(control()!, "Here");
    await flush();
    expect([shown(), notes()]).toEqual([false, []]);
    press(control()!, "Away");
    press(control()!, "Choose iMessage chat");
    await flush();
    expect([shown(), notes()]).toEqual([true, []]);
    press(control()!, "Close");
    expect([shown(), notes()]).toEqual([false, []]);
    control()!.querySelector<HTMLButtonElement>(".availability-settings")!.click();
    await flush();
    expect(shown()).toBe(true);
    expect(fresh.value?.mode).toBe("here");
  });
});
