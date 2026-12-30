// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { observeStop, stopped } from "./stopSignal";
import {
  roomCount,
  roomLabel,
  roomListSection,
  RETRY_GAPS_MS,
  type OwnedRoom,
  type Unlisted,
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
  created: Date.UTC(2026, 8, 14, 12),
  project: null,
  name: null,
};
const TEST: OwnedRoom = {
  room: "00112233445566778899aabbccddeeff",
  relay: "https://relay-staging.yoke.is",
  test_server: true,
  created: Date.UTC(2026, 7, 3, 12),
  project: "p2",
  name: "Arcanist",
};

interface Failure { kind: string; message: string }
const LIVE_SERVER = "https://yoke.is";
const TEST_SERVER = "https://relay-staging.yoke.is";
const BOTH = [LIVE_SERVER, TEST_SERVER];

function fake(rooms = [HERE, ELSEWHERE]) {
  const state = {
    rooms,
    failDelete: null as Failure | null,
    stillShared: false,
    failList: false,
    quota: 50 as number | null,
    unlisted: [] as Unlisted[],
  };
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "room_owned") {
      if (state.failList)
        throw {
          kind: "refused",
          message:
            "Yoke's server didn't accept your sign-in. Sign out and log in again.",
        };
      return { rooms: state.rooms, quota: state.quota, asked: BOTH, unlisted: state.unlisted };
    }
    if (cmd === "room_delete") {
      if (state.failDelete)
        throw state.failDelete;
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
  const { el, stop } = roomListSection(call as never);
  open.push(stop);
  document.body.append(el);
  await flush();
  return el;
}
const open: (() => void)[] = [];

beforeEach(() => observeStop(false));
afterEach(() => {
  for (const stop of open.splice(0)) stop();
  document.body.replaceChildren();
  vi.useRealTimers();
});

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
    state.failDelete = refused("Sharing is busy right now. Wait a minute, then try again.");
    el = await mount(call);
    await stopSharing(el);
    expect(el.textContent).toContain(
      "Stop sharing didn't go through for Website: Sharing is busy right now.",
    );
    expect(el.querySelectorAll("li")).toHaveLength(2);
  });

  it("says why a project kept on the server can't be stopped, when the list didn't know it yet", async () => {
    const { call, state } = fake();
    state.failDelete = refused("This project is kept on Yoke's server, so sharing can't be stopped here. Open it at app.yoke.is to choose who is in it.");
    const el = await mount(call);
    await stopSharing(el);
    expect(el.textContent).toContain(`Stop sharing didn't go through for Website: ${state.failDelete.message}`);
    expect(el.textContent).not.toContain("couldn't confirm");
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
    state.unlisted = [unread({ kind: "unclear", message: "couldn't reach the relay" })];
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

const UNREACHABLE: Failure = { kind: "passing", message: "Yoke can't reach the sharing service. Check your connection, then try again." };
const refused = (message: string): Failure => ({ kind: "refused", message });
const BUSY = refused("Sharing is busy right now.");
const NOT_ACCEPTED = refused("Yoke's server didn't accept your sign-in.");
const unread = (why: Failure, server = "Yoke's server"): Unlisted => ({ ...why, server, relay: server === "Yoke's test server" ? TEST_SERVER : LIVE_SERVER });
/** `listed`, read with the sign-in of `account`. */
const listedFor = (account: string, ...of: Parameters<typeof listed>) => ({ ...listed(...of), account });
const listed = (rooms: OwnedRoom[], unlisted: Unlisted[] = [], asked = BOTH) => ({ rooms, quota: unlisted.length ? null : 50, asked, unlisted });

interface Waiting {
  promise: Promise<unknown>;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}
/** Reads and deletes that answer only when the test says so. */
function byHand() {
  const reads: Waiting[] = [];
  const deletes: Waiting[] = [];
  const call = vi.fn((cmd: string) => {
    const p = {} as Waiting;
    p.promise = new Promise((resolve, reject) => Object.assign(p, { resolve, reject }));
    (cmd === "room_owned" ? reads : deletes).push(p);
    return p.promise;
  });
  const answer = async (p: Waiting, v: unknown) => { p.resolve(v); await flush(); };
  /** A server that couldn't be read is an answer that says so; anything else is a refusal. */
  const fail = async (p: Waiting, why: Failure | Unlisted) => {
    if ("server" in why) p.resolve({ rooms: [], quota: null, asked: [why.relay], unlisted: [why] });
    else p.reject(why);
    await flush();
  };
  return { call, reads, deletes, answer, fail };
}
async function stopSharing(el: HTMLElement, row = 0) {
  buttons(el, "Stop sharing…")[row].click();
  await flush();
  buttons(el, "Stop sharing")[0].click();
  await flush();
}
/** Fails every read until the section gives up by itself. */
async function giveUp({ reads, fail }: ReturnType<typeof byHand>, why = unread(UNREACHABLE)) {
  for (const gap of RETRY_GAPS_MS) {
    await fail(reads.at(-1)!, why);
    await vi.advanceTimersByTimeAsync(gap);
  }
  await fail(reads.at(-1)!, why);
}

describe("room list when the server can't be reached", () => {
  beforeEach(() => vi.useFakeTimers());

  it("tries again by itself with growing gaps, says so, then offers Try again", async () => {
    const h = byHand();
    const el = await mount(h.call);
    expect(RETRY_GAPS_MS.every((g, i) => i === 0 || g > RETRY_GAPS_MS[i - 1])).toBe(true);
    for (const [i, gap] of RETRY_GAPS_MS.entries()) {
      await h.fail(h.reads[i], unread(UNREACHABLE));
      expect(el.textContent).toContain("Yoke can't reach the sharing service.");
      expect(el.textContent).toContain("Trying again…");
      expect(buttons(el, "Try again")).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(gap - 1);
      expect(h.reads).toHaveLength(i + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.reads).toHaveLength(i + 2);
      expect(el.textContent).toContain("Trying again…");
    }
    await h.fail(h.reads.at(-1)!, unread(UNREACHABLE));
    expect(el.textContent).not.toContain("Trying again…");
    await vi.advanceTimersByTimeAsync(600_000);
    expect(h.reads).toHaveLength(RETRY_GAPS_MS.length + 1);

    buttons(el, "Try again")[0].click();
    await flush();
    expect(h.reads).toHaveLength(RETRY_GAPS_MS.length + 2);
    expect(el.textContent).toContain("Trying again…");
    await h.answer(h.reads.at(-1)!, listed([HERE]));
    expect(el.textContent).toContain("1 of 50 shared projects");
    expect(el.textContent).not.toContain("can't reach");
    expect(buttons(el, "Try again")).toHaveLength(0);
  });

  it("keeps the last list on screen and says it may be out of date", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([HERE, ELSEWHERE]));
    expect(el.textContent).not.toContain("out of date");
    await stopSharing(el);
    await h.answer(h.deletes[0], null);
    await h.fail(h.reads[1], unread(UNREACHABLE));
    expect(el.querySelectorAll("li")).toHaveLength(1);
    expect(el.textContent).toContain("This list may be out of date.");
    expect(el.textContent).toContain("Projects shared on Yoke's server couldn't be refreshed: Yoke can't reach the sharing service.");
    expect(el.textContent).not.toContain("aren't listed");
    await vi.advanceTimersByTimeAsync(RETRY_GAPS_MS[0]);
    await h.answer(h.reads[2], listed([ELSEWHERE]));
    expect(el.textContent).not.toContain("out of date");
  });

  it("keeps the rows of a server it can't read any more, and tries that one again", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([HERE, TEST]));
    await stopSharing(el);
    await h.fail(h.deletes[0], BUSY);
    await h.answer(h.reads[1], { rooms: [HERE], quota: 50, asked: BOTH, unlisted: [unread(UNREACHABLE, "Yoke's test server")] });
    expect([...el.querySelectorAll(".room-name")].map((n) => n.textContent)).toHaveLength(2);
    expect(el.textContent).toContain("This list may be out of date.");
    expect(el.textContent).toContain("Trying again…");
    await vi.advanceTimersByTimeAsync(RETRY_GAPS_MS[0]);
    await h.answer(h.reads[2], listed([HERE]));
    expect(el.querySelectorAll("li")).toHaveLength(1);
    expect(el.textContent).not.toContain("out of date");
  });

  it("keeps the rows of the server that wasn't read, and only those, on an app with its own server", async () => {
    const own = { ...HERE, relay: "https://relay.example" };
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([own, ELSEWHERE], [unread(UNREACHABLE)]));
    await vi.advanceTimersByTimeAsync(RETRY_GAPS_MS[0]);
    // The app's own server answers, without the project someone stopped elsewhere.
    await h.answer(h.reads[1], { rooms: [], quota: 50, asked: [own.relay, LIVE_SERVER], unlisted: [unread(UNREACHABLE, "another of Yoke's servers")] });
    const names = [...el.querySelectorAll(".room-name")].map((n) => n.textContent?.split(" · ")[0]);
    expect(names).toEqual(["Not open on this Mac"]);
  });

  it("never shows one project twice", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([{ ...HERE, project: TEST.project }]));
    await stopSharing(el);
    await h.fail(h.deletes[0], UNREACHABLE);
    await h.answer(h.reads[1], listed([TEST], [unread(UNREACHABLE)]));
    expect(el.querySelectorAll("li")).toHaveLength(1);
  });

  it("doesn't call an empty list out of date, and says each thing once to a screen reader", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([HERE]));
    await stopSharing(el);
    await h.answer(h.deletes[0], null);
    await h.fail(h.reads[1], unread(UNREACHABLE));
    expect(el.textContent).not.toContain("out of date");
    const said = el.querySelector("[role=status]")!.firstElementChild;
    await vi.advanceTimersByTimeAsync(RETRY_GAPS_MS[0]);
    expect(el.querySelector("[role=status]")!.firstElementChild).toBe(said);
    await h.fail(h.reads[2], unread(refused("Yoke couldn't use your saved sign-in.")));
    // Waiting doesn't unlock a Keychain.
    expect(el.textContent).not.toContain("Trying again…");
    expect(buttons(el, "Try again")[0].closest("[role=status]")).toBeNull();
  });

  it("gives the keyboard back to Try again when that try fails too", async () => {
    observeStop(true);
    const h = byHand();
    const el = await mount(h.call);
    await h.fail(h.reads[0], unread(UNREACHABLE));
    buttons(el, "Try again")[0].focus();
    buttons(el, "Try again")[0].click();
    await flush();
    await h.fail(h.reads[1], unread(UNREACHABLE));
    expect(document.activeElement).toBe(buttons(el, "Try again")[0]);
  });

  it("drops a read's answer that lands during a Stop sharing", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], { ...listed([HERE, TEST]), unlisted: [unread(UNREACHABLE, "another of Yoke's servers")] });
    await vi.advanceTimersByTimeAsync(RETRY_GAPS_MS[0]);
    await stopSharing(el);
    await h.answer(h.reads[1], listed([ELSEWHERE]));
    expect(el.textContent).toContain("Website");
    expect(h.reads).toHaveLength(2);
    await h.answer(h.deletes[0], null);
    expect(h.reads).toHaveLength(3);
  });

  it("ends with Settings itself", async () => {
    const { closeSettings, settingsView } = await import("./settings");
    const reads = vi.fn();
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "room_owned") {
        reads();
        return { rooms: [], quota: null, asked: [LIVE_SERVER], unlisted: [unread(UNREACHABLE)] };
      }
      return cmd === "accounts_list" ? [] : null;
    });
    closeSettings();
    document.body.append(settingsView(call as never));
    await flush();
    expect(reads).toHaveBeenCalledTimes(1);
    closeSettings();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("keeps the keyboard on Try again when something else redraws the section", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([HERE], [unread(NOT_ACCEPTED, "Yoke's test server")]));
    const again = buttons(el, "Try again")[0];
    again.focus();
    buttons(el, "Stop sharing…")[0].click();
    expect(buttons(el, "Try again")[0]).toBe(again);
    expect(document.activeElement).toBe(again);
  });

  it("knows a server by its address however it is written", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([{ ...HERE, relay: "https://Yoke.is/" }, TEST]));
    await stopSharing(el, 1);
    await h.answer(h.deletes[0], null);
    // That server was asked, and no longer has it.
    await h.answer(h.reads[1], listed([]));
    expect(el.querySelectorAll("li")).toHaveLength(0);
  });

  it("tries again by itself when the sign-in couldn't be renewed", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.fail(h.reads[0], unread({ kind: "sign_in_unreachable", message: "Yoke can't reach its sign-in service." }));
    expect(el.textContent).toContain("Trying again…");
    await vi.advanceTimersByTimeAsync(RETRY_GAPS_MS[0]);
    expect(h.reads).toHaveLength(2);
  });

  it("draws nothing at a global Stop once Settings closed", async () => {
    const h = byHand();
    const { el, stop } = roomListSection(h.call as never);
    document.body.append(el);
    await flush();
    await h.fail(h.reads[0], unread(UNREACHABLE));
    stop();
    const before = el.innerHTML;
    stopped();
    expect(el.innerHTML).toBe(before);
  });

  it("stops when Settings closes, also with a read under way", async () => {
    const h = byHand();
    const { el, stop } = roomListSection(h.call as never);
    await h.fail(h.reads[0], unread(UNREACHABLE));
    stop();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(h.reads).toHaveLength(1);

    const second = roomListSection(h.call as never);
    second.stop();
    const before = second.el.textContent;
    await h.fail(h.reads[1], unread(UNREACHABLE));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(h.reads).toHaveLength(2);
    expect(second.el.textContent).toBe(before);
    expect(el.isConnected).toBe(false);
  });

  it("stops trying by itself when everything is stopped, and offers Try again", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.fail(h.reads[0], unread(UNREACHABLE));
    stopped();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(h.reads).toHaveLength(1);
    expect(el.textContent).not.toContain("Trying again…");
    buttons(el, "Try again")[0].click();
    await flush();
    await h.fail(h.reads[1], unread(UNREACHABLE));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(h.reads).toHaveLength(2);
    expect(buttons(el, "Try again")).toHaveLength(1);
  });

  it("never has two reads under way, and drops one a Stop sharing overtook", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], { ...listed([HERE, TEST]), unlisted: [unread(UNREACHABLE, "another of Yoke's servers")] });
    await vi.advanceTimersByTimeAsync(RETRY_GAPS_MS[0]);
    expect(h.reads).toHaveLength(2);
    await stopSharing(el);
    await h.answer(h.deletes[0], null);
    // The read under way began before the stop: no second one starts beside it.
    expect(h.reads).toHaveLength(2);
    await h.answer(h.reads[1], listed([HERE, TEST]));
    expect(h.reads).toHaveLength(3);
    expect(el.querySelectorAll("li")).toHaveLength(1);
    await h.answer(h.reads[2], listed([TEST]));
    expect(el.querySelectorAll("li")).toHaveLength(1);
    expect(el.textContent).toContain("Stopped sharing Website.");
  });

  it("doesn't read the list again by itself while a Stop sharing is under way", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], { ...listed([HERE, TEST]), unlisted: [unread(UNREACHABLE, "another of Yoke's servers")] });
    await stopSharing(el);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(h.reads).toHaveLength(1);
    await h.answer(h.deletes[0], null);
    expect(h.reads).toHaveLength(2);
  });

  it.each([
    [{ kind: "signed_out", message: "signed out; sign in again" }, "You're signed out. Log in to see your shared projects."],
    [NOT_ACCEPTED, "Yoke's server didn't accept your sign-in."],
    [BUSY, "Sharing is busy right now."],
  ])("doesn't try again by itself after a failure that waiting won't fix (%#)", async (why, says) => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], { rooms: [], quota: null, asked: BOTH, unlisted: [unread(why), unread(why, "Yoke's test server")] });
    expect(el.textContent).toContain(says);
    expect(el.textContent).not.toContain("Trying again…");
    // A person who has logged in since needs a way on.
    expect(buttons(el, "Try again")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(h.reads).toHaveLength(1);
  });

  it("keeps the confirmation's own buttons while it tries again", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], { ...listed([HERE, TEST]), unlisted: [unread(UNREACHABLE, "another of Yoke's servers")] });
    buttons(el, "Stop sharing…")[0].click();
    const sure = buttons(el, "Stop sharing")[0];
    await vi.advanceTimersByTimeAsync(RETRY_GAPS_MS[0]);
    expect(buttons(el, "Stop sharing")[0]).toBe(sure);
  });
});

describe("Stop sharing that gets no clear answer", () => {
  beforeEach(() => vi.useFakeTimers());

  it("says it can't tell, reloads the list, and never sends it again by itself", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([HERE, ELSEWHERE]));
    await stopSharing(el);
    await h.fail(h.deletes[0], UNREACHABLE);
    expect(el.textContent).toContain("Yoke couldn't confirm whether Website stopped being shared.");
    expect(el.textContent).not.toContain("didn't go through");
    expect(el.textContent).not.toContain("so it's still shared");
    expect(h.reads).toHaveLength(2);
    // The list can't be read either: what happened stays unknown.
    await giveUp(h);
    expect(el.textContent).toContain("Yoke couldn't confirm whether Website stopped being shared.");
    expect(el.textContent).toContain("This list may be out of date.");
    await vi.advanceTimersByTimeAsync(600_000);
    expect(h.deletes).toHaveLength(1);
  });

  it.each([
    ["lists that account's projects", listedFor("user_b", [ELSEWHERE])],
    ["lists none", listedFor("user_b", [])],
    ["can't be read", { ...listedFor("user_b", [], [unread(UNREACHABLE)]), asked: [LIVE_SERVER] }],
  ])("forgets an unconfirmed stop once another account is signed in, when the read %s", async (_, theirs) => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listedFor("user_a", [HERE, TEST]));
    await stopSharing(el);
    await h.fail(h.deletes[0], UNREACHABLE);
    // Signed out between the two: nobody's list, so nothing is known to have changed hands yet.
    const out = { kind: "signed_out", message: "signed out; sign in again" };
    await h.answer(h.reads[1], { ...listed([], [unread(out)], [LIVE_SERVER]), account: null });
    expect(el.textContent).toContain("Yoke couldn't confirm whether Website stopped being shared.");
    buttons(el, "Try again")[0].click();
    await flush();
    await h.answer(h.reads[2], theirs);
    expect(el.textContent).not.toContain("Website");
    expect(el.textContent).not.toContain("Arcanist");
    expect(el.textContent).not.toContain("no longer shared");
    // Nor does any later read bring it back.
    await vi.advanceTimersByTimeAsync(RETRY_GAPS_MS[0]);
    if (h.reads[3]) await h.answer(h.reads[3], listedFor("user_b", []));
    expect(el.textContent).not.toContain("Website");
  });

  it("drops why a press was refused, and a press waiting for its second one, once another account is signed in", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listedFor("user_a", [HERE, ELSEWHERE]));
    await stopSharing(el);
    await h.fail(h.deletes[0], BUSY);
    await h.answer(h.reads[1], listedFor("user_a", [HERE, ELSEWHERE], [unread(UNREACHABLE, "Yoke's test server")]));
    expect(el.textContent).toContain("Stop sharing didn't go through for Website");
    buttons(el, "Stop sharing…")[0].click();
    expect(buttons(el, "Cancel")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(RETRY_GAPS_MS[0]);
    // The other account is in the same project, so its row is there too.
    await h.answer(h.reads[2], listedFor("user_b", [HERE]));
    expect(el.textContent).not.toContain("didn't go through");
    expect(buttons(el, "Cancel")).toHaveLength(0);
  });

  it("drops how an earlier unconfirmed stop ended once another account is signed in", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listedFor("user_a", [HERE, TEST]));
    await stopSharing(el);
    await h.fail(h.deletes[0], UNREACHABLE);
    await h.answer(h.reads[1], listedFor("user_a", [HERE, TEST]));
    await stopSharing(el, 1);
    await h.fail(h.deletes[1], UNREACHABLE);
    // One is gone; the other is still listed, so the list is read again.
    await h.answer(h.reads[2], listedFor("user_a", [TEST]));
    expect(el.textContent).toContain("Website is no longer shared.");
    await vi.advanceTimersByTimeAsync(RETRY_GAPS_MS[0]);
    await h.answer(h.reads[3], listedFor("user_b", []));
    expect(el.textContent).not.toContain("no longer shared");
    expect(el.textContent).not.toContain("Arcanist");
  });

  it("still says how an unconfirmed stop ended when the same person signs in again", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listedFor("user_a", [HERE, ELSEWHERE]));
    await stopSharing(el);
    await h.fail(h.deletes[0], UNREACHABLE);
    await h.answer(h.reads[1], listedFor("user_a", [ELSEWHERE]));
    expect(el.textContent).toContain("Website is no longer shared.");
  });

  it.each([
    [[HERE, ELSEWHERE], [], "Website is still listed as shared, so Stop sharing hasn't gone through. Press it again to stop. If it keeps failing, use Report a problem."],
    [[ELSEWHERE], [], "Website is no longer shared."],
    [[{ ...HERE, room: "11112222333344445555666677778888" }], [], "Website is still shared: it's in the list below."],
    [[TEST], [unread(NOT_ACCEPTED)], "Yoke couldn't confirm whether Website stopped being shared."],
  ])("says what the list then shows (%#)", async (rooms, unlisted, says) => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([HERE, ELSEWHERE]));
    await stopSharing(el);
    await h.fail(h.deletes[0], UNREACHABLE);
    await h.answer(h.reads[1], listed(rooms, unlisted));
    expect(el.textContent).toContain(says);
    expect(h.deletes).toHaveLength(1);
  });

  it("never says a moved project stopped being shared when only its old sharing ended", async () => {
    const old: OwnedRoom = { ...TEST, project: null, name: "Launch plan", old_room: true };
    const other: OwnedRoom = { ...TEST, room: "11112222333344445555666677778888" };
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([old, other]));
    buttons(el, "End old sharing…")[0].click();
    buttons(el, "End old sharing")[0].click();
    await h.fail(h.deletes[0], UNREACHABLE);
    await h.answer(h.reads[1], listed([other]));
    expect(el.textContent).toContain("Ended the old sharing for Launch plan.");
    expect(el.textContent).toContain("The project is still shared from Yoke's server.");
    expect(el.textContent).not.toContain("no longer shared");
  });

  it("names the old sharing, not the project, when ending it was refused or got no clear answer", async () => {
    const old: OwnedRoom = { ...TEST, project: "p1", name: "Launch plan", old_room: true };
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([old]));
    const end = () => {
      buttons(el, "End old sharing…")[0].click();
      buttons(el, "End old sharing")[0].click();
    };
    end();
    await h.fail(h.deletes[0], UNREACHABLE);
    expect(el.textContent).toContain("Yoke couldn't confirm whether the old sharing for Launch plan ended.");
    await h.answer(h.reads[1], listed([old]));
    expect(el.textContent).toContain("The old sharing for Launch plan is still listed, so ending it hasn't gone through.");
    end();
    await h.fail(h.deletes[1], BUSY);
    expect(el.textContent).toContain("Ending the old sharing didn't go through for Launch plan this time: Sharing is busy right now");
    expect(el.querySelector(".room-notes")!.textContent).not.toContain("Stop sharing");
  });

  it.each(["test", "live"] as const)("keeps both rows of a project that moved while its %s server can't be read", async (down) => {
    const kept: OwnedRoom = { ...HERE, on_server: true };
    const old: OwnedRoom = { ...TEST, project: "p1", name: "Website", old_room: true };
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([kept, old]));
    // Another press makes it read the list again. The Mac app can only tell that a room is the old
    // one while the live server says it keeps the project.
    buttons(el, "End old sharing…")[0].click();
    buttons(el, "End old sharing")[0].click();
    await h.fail(h.deletes[0], BUSY);
    await h.answer(h.reads[1], down === "test" ? listed([kept], [unread(UNREACHABLE, "Yoke's test server")]) : listed([{ ...old, old_room: false }], [unread(UNREACHABLE)]));
    expect(el.querySelectorAll("li")).toHaveLength(2);
    expect(buttons(el, "End old sharing…")).toHaveLength(1);
    expect(el.textContent).toContain("This list may be out of date.");
  });

  it("doesn't promise that a project on the test server stops being shared while the live server can't be read", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([{ ...TEST, project: "p1", name: "Website" }], [unread(NOT_ACCEPTED)]));
    buttons(el, "Stop sharing…")[0].click();
    expect(el.textContent).toContain("Everyone who joined may be disconnected, and its links stop working. If the project is kept on Yoke's server, it stays shared from there.");
    expect(el.textContent).not.toContain("Everyone who joined is disconnected");
  });

  it("keeps the project's row when the server keeps it and only its old room ended", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([HERE, ELSEWHERE]));
    await stopSharing(el);
    await h.answer(h.deletes[0], true);
    await h.answer(h.reads[1], listed([], [unread(UNREACHABLE)]));
    expect(el.textContent).toContain("Ended the old sharing for Website.");
    expect(el.querySelectorAll("li")).toHaveLength(2);
    expect(el.querySelectorAll("li")[0].textContent).toContain("kept on Yoke's server");
  });

  it("doesn't ask for another press once the project is kept on the server, where there is none", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([HERE]));
    await stopSharing(el);
    await h.fail(h.deletes[0], UNREACHABLE);
    await h.answer(h.reads[1], listed([{ ...HERE, on_server: true }]));
    expect(el.textContent).toContain("kept on Yoke's server");
    expect(el.textContent).not.toContain("Press it again");
    expect(el.textContent).not.toContain("couldn't confirm");
  });

  const LIVE: OwnedRoom = { ...HERE, project: "p2", name: "Arcanist" };
  const UNSURE = "Yoke couldn't confirm whether Arcanist stopped being shared.";
  it("doesn't settle a moved project's stop while either of its servers can't be read", async () => {
    // Its old room was listed since the live server couldn't be read, and Stop sharing ends both.
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([TEST], [unread(UNREACHABLE)]));
    await stopSharing(el);
    await h.fail(h.deletes[0], UNREACHABLE);
    await h.answer(h.reads[1], listed([], [unread(UNREACHABLE)]));
    expect(el.textContent).toContain(UNSURE);
    expect(el.textContent).not.toContain("no longer shared");
    await vi.advanceTimersByTimeAsync(RETRY_GAPS_MS[0]);
    await h.answer(h.reads[2], listed([LIVE]));
    expect(el.textContent).toContain("Arcanist is still shared: it's in the list below.");
  });

  it("doesn't take a row from an earlier read as proof that it is still shared", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([LIVE]));
    await stopSharing(el);
    await h.fail(h.deletes[0], UNREACHABLE);
    await h.answer(h.reads[1], listed([], [unread(UNREACHABLE)]));
    expect(el.textContent).toContain(UNSURE);
    expect(el.querySelectorAll("li")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(RETRY_GAPS_MS[0]);
    await h.answer(h.reads[2], listed([]));
    expect(el.textContent).toContain("Arcanist is no longer shared.");
  });

  it("counts a server that couldn't check the sign-in as no clear answer", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([HERE]));
    await stopSharing(el);
    await h.fail(h.deletes[0], { kind: "passing", message: "Yoke's sign-in service can't be reached right now. Try again in a minute." });
    expect(el.textContent).toContain("Yoke couldn't confirm whether Website stopped being shared.");
  });

  it.each([
    [{ kind: "signed_out", message: "signed out; sign in again" }, "Stop sharing didn't go through for Website: you're signed out. Log in, then try again."],
    [{ kind: "sign_in_unreachable", message: "Yoke can't reach its sign-in service. Check your connection, then try again." }, "Stop sharing didn't go through for Website: Yoke can't reach its sign-in service. Check your connection, then try again."],
    [{ kind: "refused", message: "A move of this project to its project server isn't settled, so that server may hold the only live copy of its tasks. Finish the move in Project details first." }, "Stop sharing didn't go through for Website: A move of this project to its project server isn't settled, so that server may hold the only live copy of its tasks. Finish the move in Project details first."],
    [{ kind: "old_room_kept", message: "Sharing didn't stop: the project's room on Yoke's test server couldn't be deleted, so its links would still let people in. Try again in a minute." }, "Stop sharing didn't finish for Website: Yoke couldn't confirm that its share on Yoke's test server was deleted. Try again in a minute."],
  ])("says plainly that it didn't go through, and why (%#)", async (why, says) => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([HERE]));
    await stopSharing(el);
    await h.fail(h.deletes[0], why);
    expect(el.textContent).toContain(says);
    expect(h.deletes).toHaveLength(1);
  });

  it("doesn't let a refused press answer for an earlier one it couldn't confirm", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([HERE]));
    await stopSharing(el);
    await h.fail(h.deletes[0], UNREACHABLE);
    await giveUp(h);
    await stopSharing(el);
    await h.fail(h.deletes[1], { kind: "sign_in_unreachable", message: "Yoke can't reach its sign-in service. Check your connection, then try again." });
    expect(el.textContent).toContain("Yoke couldn't confirm whether Website stopped being shared.");
    expect(el.textContent).toContain("Stop sharing didn't go through for Website this time:");
    expect(el.textContent).not.toContain("still shared:");
    await h.answer(h.reads.at(-1)!, listed([]));
    expect(el.textContent).toContain("Website is no longer shared.");
    expect(el.textContent).not.toContain("didn't go through");
    expect(el.textContent).not.toContain("couldn't confirm");
  });

  it("says it is still shared as soon as a server lists it, and why a press was refused", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([HERE]));
    await stopSharing(el);
    await h.fail(h.deletes[0], UNREACHABLE);
    await giveUp(h);
    await stopSharing(el);
    await h.fail(h.deletes[1], BUSY);
    // The test server never answers.
    await h.answer(h.reads.at(-1)!, listed([HERE], [unread(refused("Yoke couldn't use your saved sign-in."), "Yoke's test server")]));
    expect(el.textContent).toContain("Website is still listed as shared, so Stop sharing hasn't gone through.");
    expect(el.textContent).toContain("Sharing is busy right now.");
    expect(el.textContent).not.toContain("couldn't confirm");
  });

  it("doesn't say a project is gone from the test server when that server may not have been asked", async () => {
    // Shared from another Mac: the Mac app asks the test server only while a project here is on it.
    const far = { ...TEST, room: "aaaabbbbccccddddeeeeffff00001111", project: null, name: null };
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([HERE, far, TEST]));
    await stopSharing(el, 1);
    await h.fail(h.deletes[0], UNREACHABLE);
    await giveUp(h);
    await stopSharing(el, 2);
    await h.answer(h.deletes[1], null);
    await h.answer(h.reads.at(-1)!, listed([HERE], [], [LIVE_SERVER]));
    expect(el.textContent).toContain("Yoke couldn't confirm whether the project you shared on Aug 3, 2026 stopped being shared. Press Stop sharing again to make sure.");
    expect(el.textContent).not.toContain("no longer shared");
    expect(el.querySelectorAll("li")).toHaveLength(2);
    // One already gone is fine to the server, so pressing again settles it.
    await stopSharing(el, 1);
    await h.answer(h.deletes[2], null);
    await h.answer(h.reads.at(-1)!, listed([HERE], [], [LIVE_SERVER]));
    expect(el.textContent).toContain("Stopped sharing the project you shared on Aug 3, 2026.");
    expect(el.textContent).not.toContain("couldn't confirm");
    expect(el.querySelectorAll("li")).toHaveLength(1);
  });

  it("takes back still listed when a later read no longer lists the project", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([HERE, TEST]));
    await stopSharing(el);
    await h.fail(h.deletes[0], UNREACHABLE);
    // The server finishes the stop only after this read, and the test server can't be read yet.
    await h.answer(h.reads[1], listed([HERE], [unread(UNREACHABLE, "Yoke's test server")]));
    expect(el.textContent).toContain("Website is still listed as shared");
    await vi.advanceTimersByTimeAsync(RETRY_GAPS_MS[0]);
    await h.answer(h.reads[2], listed([TEST]));
    expect(el.textContent).toContain("Website is no longer shared.");
    expect(el.textContent).not.toContain("still listed");
  });

  it("takes back why a press was refused once the project is gone", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([HERE]));
    await stopSharing(el);
    await h.fail(h.deletes[0], UNREACHABLE);
    await giveUp(h);
    await stopSharing(el);
    await h.fail(h.deletes[1], BUSY);
    await h.answer(h.reads.at(-1)!, listed([HERE], [unread(UNREACHABLE, "Yoke's test server")]));
    expect(el.textContent).toContain("Sharing is busy right now.");
    await vi.advanceTimersByTimeAsync(RETRY_GAPS_MS[0]);
    await h.answer(h.reads.at(-1)!, listed([]));
    expect(el.textContent).toContain("Website is no longer shared.");
    expect(el.textContent).not.toContain("Sharing is busy right now.");
  });

  it("keeps a test server project it saw listed when that server is no longer asked", async () => {
    const far = { ...TEST, room: "aaaabbbbccccddddeeeeffff00001111", project: null, name: null };
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([far, TEST]));
    await stopSharing(el);
    await h.fail(h.deletes[0], UNREACHABLE);
    await h.answer(h.reads[1], listed([far, TEST]));
    expect(el.textContent).toContain("The project you shared on Aug 3, 2026 is still listed as shared");
    await stopSharing(el, 1);
    await h.answer(h.deletes[1], null);
    await h.answer(h.reads[2], listed([], [], [LIVE_SERVER]));
    expect(el.querySelectorAll("li")).toHaveLength(1);
    expect(el.textContent).toContain("Press Stop sharing again to make sure.");
  });

  it.each([
    ["listed once more first", true],
    ["gone at once", false],
  ])("settles a test server project whose row that server already took away (%s)", async (_, again) => {
    const far = { ...TEST, room: "aaaabbbbccccddddeeeeffff00001111", project: null, name: null };
    const blog = { ...HERE, room: "11112222333344445555666677778888", project: "p7", name: "Blog" };
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([blog, far, TEST]));
    await stopSharing(el, 1);
    await h.fail(h.deletes[0], UNREACHABLE);
    if (again) {
      await h.answer(h.reads.at(-1)!, listed([blog, far, TEST]));
      await stopSharing(el);
      await h.answer(h.deletes.at(-1)!, null);
    }
    // The test server answers without it, while the live one can't be read.
    await h.answer(h.reads.at(-1)!, listed([TEST], [unread(UNREACHABLE)]));
    // Then the last project here on the test server goes, so that server isn't asked again.
    await stopSharing(el, buttons(el, "Stop sharing…").length - (again ? 1 : 2));
    await h.answer(h.deletes.at(-1)!, null);
    await h.answer(h.reads.at(-1)!, listed([], [], [LIVE_SERVER]));
    expect(el.textContent).toContain("The project you shared on Aug 3, 2026 is no longer shared.");
    expect(el.textContent).not.toContain("Press Stop sharing again");
  });

  it("keeps an unconfirmed stop in view while another project is stopped", async () => {
    const h = byHand();
    const el = await mount(h.call);
    const other = { ...ELSEWHERE, name: "Garden", project: "p9" };
    await h.answer(h.reads[0], listed([HERE, other]));
    await stopSharing(el);
    await h.fail(h.deletes[0], UNREACHABLE);
    await giveUp(h);
    await stopSharing(el, 1);
    await h.answer(h.deletes[1], null);
    expect(el.textContent).toContain("Stopped sharing Garden.");
    expect(el.textContent).toContain("Yoke couldn't confirm whether Website stopped being shared.");
    await h.answer(h.reads.at(-1)!, listed([]));
    expect(el.textContent).toContain("Stopped sharing Garden.");
    expect(el.textContent).toContain("Website is no longer shared.");
  });

  it("tells two unconfirmed stops of projects not on this Mac apart by when they were shared", async () => {
    const other = { ...ELSEWHERE, room: "11112222333344445555666677778888", created: Date.UTC(2026, 9, 20, 12) };
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([ELSEWHERE, other]));
    for (const row of [0, 1]) {
      await stopSharing(el, row);
      await h.fail(h.deletes[row], UNREACHABLE);
      await h.answer(h.reads.at(-1)!, listed([ELSEWHERE, other]));
    }
    const said = el.querySelector(".room-notes")!.textContent;
    expect(said).toContain("The project you shared on Sep 14, 2026 is still listed");
    expect(said).toContain("The project you shared on Oct 20, 2026 is still listed");
  });

  it("doesn't ask for another press while that press is under way", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([HERE]));
    await stopSharing(el);
    await h.fail(h.deletes[0], UNREACHABLE);
    await giveUp(h);
    await stopSharing(el);
    expect(el.textContent).toContain("Stopping…");
    expect(el.textContent).not.toContain("couldn't confirm");
    await h.fail(h.deletes[1], UNREACHABLE);
    expect(el.textContent).toContain("Yoke couldn't confirm whether Website stopped being shared.");
  });

  it("reads the list again by itself while a project it couldn't confirm is still listed", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([HERE, ELSEWHERE]));
    await stopSharing(el);
    await h.fail(h.deletes[0], UNREACHABLE);
    await h.answer(h.reads[1], listed([HERE, ELSEWHERE]));
    expect(el.textContent).toContain("Website is still listed as shared");
    expect(el.textContent).not.toContain("Loading…");
    // The server finishes it late.
    await vi.advanceTimersByTimeAsync(RETRY_GAPS_MS[0]);
    expect(h.reads).toHaveLength(3);
    await h.answer(h.reads[2], listed([ELSEWHERE]));
    expect(el.textContent).toContain("Website is no longer shared.");
    await vi.advanceTimersByTimeAsync(600_000);
    expect(h.reads).toHaveLength(3);
  });

  it("clears what the last stop did when another begins", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([HERE, ELSEWHERE]));
    await stopSharing(el);
    await h.fail(h.deletes[0], UNREACHABLE);
    await h.answer(h.reads[1], listed([ELSEWHERE]));
    expect(el.textContent).toContain("Website is no longer shared.");
    await stopSharing(el);
    expect(el.textContent).not.toContain("Website is no longer shared.");
  });

  it("offers no Try again while Stop sharing is under way", async () => {
    const h = byHand();
    const el = await mount(h.call);
    await h.answer(h.reads[0], listed([HERE]));
    await stopSharing(el);
    await h.fail(h.deletes[0], UNREACHABLE);
    await giveUp(h);
    expect(buttons(el, "Try again")).toHaveLength(1);
    await stopSharing(el);
    expect(buttons(el, "Try again")).toHaveLength(0);
  });

  describe.each([
    ["worked", null, "Stopped sharing Website."],
    ["was refused", { kind: "signed_out", message: "signed out; sign in again" }, "Stop sharing didn't go through for Website:"],
    ["got no clear answer", UNREACHABLE, "Yoke couldn't confirm whether Website stopped being shared."],
  ])("while one that %s is under way", (_, why, says) => {
    /** Two rows, with a try of the list under way and then the first row's Stop sharing. */
    async function during() {
      observeStop(false);
      const h = byHand();
      const { el, stop } = roomListSection(h.call as never);
      document.body.append(el);
      await flush();
      await h.answer(h.reads[0], listed([HERE, ELSEWHERE], [unread(UNREACHABLE, "another of Yoke's servers")]));
      await vi.advanceTimersByTimeAsync(RETRY_GAPS_MS[0]);
      await stopSharing(el);
      const finish = () => (why === null ? h.answer(h.deletes[0], null) : h.fail(h.deletes[0], why));
      return { h, el, stop, finish };
    }

    it("drops a read's answer and reads again", async () => {
      const { h, el, finish } = await during();
      await h.answer(h.reads[1], listed([]));
      expect(el.querySelectorAll("li")).toHaveLength(2);
      await finish();
      expect(el.textContent).toContain(says);
      expect(h.reads).toHaveLength(3);
    });

    it("takes no other press", async () => {
      const { h, el, finish } = await during();
      expect(buttons(el, "Stop sharing…").every((b) => b.disabled)).toBe(true);
      expect(buttons(el, "Try again")).toHaveLength(0);
      await finish();
      expect(h.deletes).toHaveLength(1);
    });

    it("draws and reads nothing more once Settings closes", async () => {
      const { h, el, stop, finish } = await during();
      stop();
      const before = el.innerHTML;
      await h.answer(h.reads[1], listed([]));
      await finish();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(el.innerHTML).toBe(before);
      expect(h.reads).toHaveLength(2);
    });

    it("reads once more, with no tries after it, when everything is stopped", async () => {
      const { h, el, finish } = await during();
      observeStop(true);
      await h.fail(h.reads[1], unread(UNREACHABLE));
      await finish();
      expect(el.textContent).toContain(says);
      await h.fail(h.reads[2], unread(UNREACHABLE));
      await vi.advanceTimersByTimeAsync(600_000);
      expect(h.reads).toHaveLength(3);
      observeStop(false);
    });
  });
});
