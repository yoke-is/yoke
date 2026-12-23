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
  relay: "https://yoke.is",
  test_server: false,
  created: Date.UTC(2026, 10, 2),
  project: "p1",
  name: "Website",
};
const ELSEWHERE: OwnedRoom = {
  room: "fedcba9876543210fedcba9876543210",
  relay: "https://yoke.is",
  test_server: false,
  created: Date.UTC(2026, 8, 14),
  project: null,
  name: null,
};
const TEST: OwnedRoom = {
  room: "00112233445566778899aabbccddeeff",
  relay: "https://relay-staging.yoke.is",
  test_server: true,
  created: Date.UTC(2026, 7, 3),
  project: "p2",
  name: "Arcanist",
};

function fake(rooms = [HERE, ELSEWHERE]) {
  const state = {
    rooms,
    failDelete: false,
    stillShared: false,
    failList: false,
    quota: 50 as number | null,
    unlisted: [] as string[],
  };
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "room_owned") {
      if (state.failList)
        throw {
          kind: "failed",
          message:
            "Yoke's server didn't accept your sign-in. Sign out and log in again.",
        };
      return { rooms: state.rooms, quota: state.quota, unlisted: state.unlisted };
    }
    if (cmd === "room_delete") {
      if (state.failDelete)
        throw { kind: "failed", message: "couldn't reach Yoke's server" };
      state.rooms = state.rooms.filter((r) => r.room !== args?.room);
      return state.stillShared;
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

  it("offers no Stop sharing for a project kept on the server, and says where it is", async () => {
    const kept = { ...ELSEWHERE, name: "Launch plan", on_server: true };
    const el = await mount(fake([HERE, kept]).call);
    const [here, server] = [...el.querySelectorAll("li")];
    expect(buttons(here, "Stop sharing…")).toHaveLength(1);
    expect(server.textContent).toContain("Launch plan");
    expect(server.textContent).toContain("kept on Yoke's server");
    expect(server.textContent).toContain("app.yoke.is");
    expect(server.querySelectorAll("button")).toHaveLength(0);
    expect(el.textContent).toContain("2 of 50 shared projects");
  });

  it.each([true, false])("says a moved project stays shared when only its old room ends (known before the press: %s)", async (known) => {
    const kept = { ...HERE, on_server: true };
    const old = { ...TEST, project: "p1", name: "Website", old_room: known };
    const { call, state } = fake(known ? [kept, old] : [old]);
    const el = await mount(call);
    state.stillShared = true;
    if (known) expect(el.textContent).toContain("on Yoke's test server, before it moved");
    buttons(el, known ? "End old sharing…" : "Stop sharing…")[0].click();
    await flush();
    if (known) {
      expect(el.textContent).toContain("The project stays shared from Yoke's server.");
      expect(el.textContent).not.toContain("Everyone who joined is disconnected");
    }
    // What it says comes from the answer, not from a list that may not be read after it.
    state.failList = true;
    buttons(el, known ? "End old sharing" : "Stop sharing")[0].click();
    await flush();
    expect(call).toHaveBeenCalledWith("room_delete", { room: TEST.room, relay: TEST.relay });
    expect(el.querySelector(".notice")?.textContent).toBe(
      "Ended the old sharing for Website. Its old links no longer work. The project is still shared from Yoke's server.",
    );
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
    expect(call).toHaveBeenCalledWith("room_delete", {
      room: HERE.room,
      relay: "https://yoke.is",
    });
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

  it("lists a project on the test server apart from the limit, and stops it there", async () => {
    const { call } = fake([HERE, TEST]);
    const el = await mount(call);
    const rows = [...el.querySelectorAll("li")].map(
      (li) => li.querySelector(".room-name")?.textContent ?? "",
    );
    expect(rows[1]).toMatch(/^Arcanist · shared .+ on Yoke's test server$/);
    expect(el.textContent).toContain("1 of 50 shared projects");
    buttons(el, "Stop sharing…")[1].click();
    await flush();
    buttons(el, "Stop sharing")[0].click();
    await flush();
    expect(call).toHaveBeenCalledWith("room_delete", {
      room: TEST.room,
      relay: "https://relay-staging.yoke.is",
    });
    expect(el.textContent).toContain("Stopped sharing Arcanist.");
  });

  it("shows the projects it could list and names the server it couldn't read", async () => {
    const { call, state } = fake([TEST]);
    state.quota = null;
    state.unlisted = [
      "Projects shared on Yoke's server aren't listed: couldn't reach the relay",
    ];
    const el = await mount(call);
    expect(el.textContent).toContain(
      "Projects shared on Yoke's server aren't listed: couldn't reach the relay",
    );
    expect(el.querySelectorAll("li")).toHaveLength(1);
    expect(el.textContent).not.toContain("shared projects");
    expect(el.textContent).not.toContain("You haven't shared any projects.");
    state.rooms = [];
    const empty = await mount(call);
    expect(empty.textContent).not.toContain("You haven't shared any projects.");
  });

  it("says so when there are no rooms", async () => {
    const el = await mount(fake([]).call);
    expect(el.textContent).toContain("0 of 50 shared projects");
    expect(el.textContent).toContain("You haven't shared any projects.");
  });
});
