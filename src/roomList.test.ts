// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  roomCount,
  roomLabel,
  roomListSection,
  type OwnedRoom,
} from "./roomList";

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};
const HERE: OwnedRoom = {
  room: "0123456789abcdef0123456789abcdef",
  created: Date.UTC(2026, 10, 2),
  project: "p1",
  name: "Website",
};
const ELSEWHERE: OwnedRoom = {
  room: "fedcba9876543210fedcba9876543210",
  created: Date.UTC(2026, 8, 14),
  project: null,
  name: null,
};

function fake(rooms = [HERE, ELSEWHERE]) {
  const state = { rooms, failDelete: false, failList: false };
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "room_owned") {
      if (state.failList)
        throw {
          kind: "failed",
          message:
            "Yoke's server didn't accept your sign-in. Sign out and log in again.",
        };
      return { rooms: state.rooms, quota: 50 };
    }
    if (cmd === "room_delete") {
      if (state.failDelete)
        throw { kind: "failed", message: "couldn't reach Yoke's server" };
      state.rooms = state.rooms.filter((r) => r.room !== args?.room);
      return null;
    }
    throw new Error(cmd);
  });
  return { call, state };
}
const buttons = (el: HTMLElement, label: string) =>
  [...el.querySelectorAll<HTMLButtonElement>("button")].filter(
    (b) => b.textContent === label,
  );

async function mount(call: unknown) {
  const el = roomListSection(call as never);
  document.body.append(el);
  await flush();
  return el;
}

afterEach(() => document.body.replaceChildren());

describe("room list", () => {
  it("names each room by its project here, and counts rooms against the limit", async () => {
    const el = await mount(fake().call);
    expect(el.textContent).toContain("2 of 50 shared projects");
    const rows = [...el.querySelectorAll("li")].map(
      (li) => li.querySelector(".room-name")?.textContent ?? "",
    );
    expect(rows[0]).toMatch(/^Website · shared /);
    expect(rows[1]).toMatch(/^Not open on this Mac · shared /);
    expect(roomLabel(ELSEWHERE)).toBe("Not open on this Mac");
    expect(roomLabel({ ...ELSEWHERE, project: "gone" })).toBe("A project no longer on this Mac");
    expect(roomCount(1, 1)).toBe("1 of 1 shared project");
  });

  it("deletes a room only on a second, explicit press", async () => {
    const { call, state } = fake();
    const el = await mount(call);
    buttons(el, "Stop sharing…")[0].click();
    await flush();
    expect(call).not.toHaveBeenCalledWith("room_delete", expect.anything());
    expect(el.textContent).toContain(
      "Stop sharing for good? Everyone who joined is disconnected, and its links stop working.",
    );
    buttons(el, "Cancel")[0].click();
    await flush();
    expect(buttons(el, "Stop sharing")).toHaveLength(0);

    buttons(el, "Stop sharing…")[0].click();
    await flush();
    buttons(el, "Stop sharing")[0].click();
    await flush();
    expect(call).toHaveBeenCalledWith("room_delete", { room: HERE.room });
    expect(state.rooms).toEqual([ELSEWHERE]);
    expect(el.textContent).toContain("Stopped sharing Website.");
    expect(el.textContent).toContain("1 of 50 shared projects");
  });

  it("says why a list or a delete failed, in the relay's plain words", async () => {
    const { call, state } = fake();
    state.failList = true;
    let el = await mount(call);
    expect(el.textContent).toContain(
      "Can't list your shared projects: Yoke's server didn't accept your sign-in.",
    );
    expect(el.querySelector("li")).toBeNull();
    document.body.replaceChildren();

    state.failList = false;
    state.failDelete = true;
    el = await mount(call);
    buttons(el, "Stop sharing…")[0].click();
    await flush();
    buttons(el, "Stop sharing")[0].click();
    await flush();
    expect(el.textContent).toContain(
      "Couldn't stop sharing: couldn't reach Yoke's server",
    );
    expect(el.querySelectorAll("li")).toHaveLength(2);
  });

  it("says so when there are no rooms", async () => {
    const el = await mount(fake([]).call);
    expect(el.textContent).toContain("0 of 50 shared projects");
    expect(el.textContent).toContain("You haven't shared any projects.");
  });
});
