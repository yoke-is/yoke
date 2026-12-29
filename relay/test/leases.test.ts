import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { LOG_SCHEMA } from "../src/projectLog";
import { Leases, LEASE_MINUTES, OUTCOMES, type LeaseEnv } from "../src/leases";

const MINUTE = 60_000;
const ana = { user: "ana", node: "ana-mac" }, ben = { user: "ben", node: "ben-mac" };

/** Leases in a Durable Object's own storage, at a time the test sets. */
function within(run: (t: { leases: Leases; clock: { now: number }; log: unknown[][]; again: () => Leases }) => void, setting: LeaseEnv = {}) {
  return runInDurableObject(env.CREDITS.get(env.CREDITS.newUniqueId()), (_, state) => {
    const clock = { now: 1_000_000 };
    const log: unknown[][] = [];
    state.storage.sql.exec(LOG_SCHEMA);
    const again = () => new Leases(state.storage, setting, (...event) => void log.push(event), () => clock.now);
    run({ leases: again(), clock, log, again });
  });
}
const refused = (code: string) => expect.objectContaining({ code });
const thrown = (f: () => unknown) => { try { f(); } catch (e) { return e; } return undefined; };

describe("leases", () => {
  it("is kept by renewing it, and by nothing else", () => within(({ leases, clock }) => {
    const { fence, expires } = leases.take(ana, "t-1", "app", "ana");
    expect(expires).toBe(clock.now + LEASE_MINUTES * MINUTE);
    for (let i = 0; i < 5; i++) {
      clock.now += 9 * MINUTE;
      expect(leases.renew(ana, [{ task: "t-1", fence }])).toEqual({ lost: [], stops: [] });
      expect(leases.next()).toBe(clock.now + LEASE_MINUTES * MINUTE);
    }
    expect(thrown(() => leases.take(ben, "t-1", "web", "ben"))).toEqual(refused("leased"));
    // Another Mac can't renew it, with the right number or not.
    expect(leases.renew(ben, [{ task: "t-1", fence }]).lost).toEqual(["t-1"]);
    expect(leases.renew({ ...ana, node: "ana-other" }, [{ task: "t-1", fence }]).lost).toEqual(["t-1"]);
    // Nor can another person, whatever Mac they name.
    expect(leases.renew({ ...ana, user: "ben" }, [{ task: "t-1", fence }]).lost).toEqual(["t-1"]);
    expect(leases.renew(ana, [{ task: "t-1", fence }]).lost).toEqual([]);
  }));

  it("goes back to the board after 10 minutes, or as set but no sooner than 3, and not before", async () => {
    for (const [setting, minutes] of [[undefined, 10], ["4", 4], ["3", 3], ["1", 3], ["0.1", 3], ["0", 10], ["-1", 10], ["soon", 10]] as const) {
      await within(({ leases, clock, log }) => {
        leases.take(ana, "t-1", "app", "ana");
        clock.now += minutes * MINUTE - 1;
        leases.sweep();
        expect(log.map((e) => e[1])).toEqual(["lease.taken"]);
        clock.now += 1;
        leases.sweep();
        leases.sweep();
        expect(log.slice(1)).toEqual([["server", "lease.ended", "t-1", { user: "ana", node: "ana-mac", agent: "app" }]]);
        expect(leases.next()).toBeNull();
      }, { LEASE_MINUTES: setting });
    }
  });

  it("refuses a Mac that comes back to work another took over, and says who took what", () => within(({ leases, clock, log, again }) => {
    const first = leases.take(ana, "t-1", "app", "ana");
    clock.now += 10 * MINUTE;
    const second = leases.take(ben, "t-1", "web", "ben");
    expect(second.fence).toBeGreaterThan(first.fence);
    expect(log.at(-1)).toEqual(["ben", "lease.takeover", "t-1", { node: "ben-mac", agent: "web", fence: second.fence, from: { user: "ana", node: "ana-mac", agent: "app" } }]);
    // What taking over tells the node is the task and its lease: nothing of what Ana's agent could open.
    expect(Object.keys(second).sort()).toEqual(["expires", "fence", "task"]);
    // A server restart keeps the numbers.
    const now = again();
    expect(now.renew(ana, [{ task: "t-1", fence: first.fence }]).lost).toEqual(["t-1"]);
    for (const fence of [first.fence, second.fence]) {
      expect(thrown(() => now.check(ana, "t-1", fence))).toEqual(refused("stale_lease"));
      expect(thrown(() => now.finish(ana, "t-1", fence))).toEqual(refused("stale_lease"));
    }
    now.finish(ben, "t-1", second.fence);
    expect(thrown(() => now.finish(ben, "t-1", second.fence))).toEqual(refused("stale_lease"));
    expect(thrown(() => now.take(ana, "t-1", "app", "ana"))).toEqual(refused("done"));
  }));

  it("refuses a lease that ran out even when nobody took the task and no alarm has run", () => within(({ leases, clock, log }) => {
    const { fence } = leases.take(ana, "t-1", "app", "ana");
    clock.now += 10 * MINUTE;
    expect(thrown(() => leases.finish(ana, "t-1", fence))).toEqual(refused("stale_lease"));
    // The same Mac takes it again under a new number, which isn't a takeover.
    expect(leases.take(ana, "t-1", "app", "ana").fence).toBe(fence + 1);
    // What its earlier agent still sends is under the old one.
    expect(leases.renew(ana, [{ task: "t-1", fence }]).lost).toEqual(["t-1"]);
    expect(thrown(() => leases.finish(ana, "t-1", fence))).toEqual(refused("stale_lease"));
    leases.finish(ana, "t-1", fence + 1);
    // Two people's Macs of one name are still two Macs.
    leases.take(ana, "t-2", "app", "ana");
    clock.now += 10 * MINUTE;
    leases.take({ user: "ben", node: ana.node }, "t-2", "web", "ben");
    expect(log.at(-1)?.[1]).toBe("lease.takeover");
  }));
});

describe("Stop", () => {
  it("reaches a Mac that was away, and takeover never puts the work back", () => within(({ leases, clock }) => {
    const { fence } = leases.take(ana, "t-1", "app", "ana");
    expect(leases.stop("ana", "t-1")).toEqual({ task: "t-1", outcome: null });
    clock.now += 24 * 60 * MINUTE;
    leases.sweep();
    expect(thrown(() => leases.take(ben, "t-1", "web", "ben"))).toEqual(refused("stopping"));
    // Still not stopped until the Mac says so.
    expect(leases.stop("ana", "t-1").outcome).toBeNull();
    expect(leases.stops(ben)).toEqual([]);
    expect(leases.stops(ana)).toEqual([{ task: "t-1", fence }]);
    expect(leases.renew(ana, []).stops).toEqual([{ task: "t-1", fence }]);
    leases.stopped(ana, "t-1", fence, "cancelled");
    expect(leases.stops(ana)).toEqual([]);
    expect(leases.stop("ana", "t-1").outcome).toBe("cancelled");
    expect(thrown(() => leases.take(ana, "t-1", "app", "ana"))).toEqual(refused("stopped"));
  }));

  it("keeps each outcome the Mac gives, and leaves none of them on the board", async () => {
    for (const outcome of OUTCOMES) {
      await within(({ leases }) => {
        const { fence } = leases.take(ana, "t-1", "app", "ana");
        leases.stop("ana", "t-1");
        expect(thrown(() => leases.stopped(ben, "t-1", fence, outcome))).toEqual(refused("stale_lease"));
        expect(thrown(() => leases.stopped(ana, "t-1", fence, "fine" as never))).toEqual(refused("bad_outcome"));
        leases.stopped(ana, "t-1", fence, outcome);
        expect(leases.stop("ana", "t-1")).toEqual({ task: "t-1", outcome });
        expect(thrown(() => leases.take(ben, "t-1", "web", "ben"))).toBeInstanceOf(Error);
      });
    }
  });

  it("says when there was nothing to stop, when it had finished, and when it was only waiting", () => within(({ leases, clock }) => {
    expect(leases.stop("ana", "t-0").outcome).toBe("not_found");
    const a = leases.take(ana, "t-1", "app", "ana");
    leases.finish(ana, "t-1", a.fence);
    expect(leases.stop("ana", "t-1").outcome).toBe("already_finished");
    // Its Mac is away and its lease ran out, but its agent may still be working.
    const b = leases.take(ana, "t-2", "app", "ana");
    clock.now += 10 * MINUTE;
    leases.sweep();
    expect(leases.stop("ana", "t-2").outcome).toBeNull();
    expect(thrown(() => leases.take(ben, "t-2", "web", "ben"))).toEqual(refused("stopping"));
    leases.stopped(ana, "t-2", b.fence, "cancelled");
    // Allowed again, it is on no Mac.
    leases.allow("ana", "t-2");
    expect(leases.stop("ana", "t-2").outcome).toBe("cancelled");
    expect(thrown(() => leases.take(ben, "t-2", "web", "ben"))).toEqual(refused("stopped"));
    // Finished on the Mac before the Stop got there.
    const c = leases.take(ana, "t-3", "app", "ana");
    leases.stop("ana", "t-3");
    leases.finish(ana, "t-3", c.fence);
    expect(leases.stop("ana", "t-3").outcome).toBe("already_finished");
  }));

  it("ends as unconfirmed when its Mac is removed, whose other work goes back to the board", () => within(({ leases, log }) => {
    leases.take(ana, "t-1", "app", "ana");
    leases.take(ana, "t-2", "app", "ana");
    const { fence } = leases.take(ben, "t-3", "web", "ben");
    leases.stop("ana", "t-1");
    leases.removed(ana);
    expect(leases.stop("ana", "t-1").outcome).toBe("unconfirmed");
    expect(thrown(() => leases.take(ben, "t-1", "web", "ben"))).toEqual(refused("stopped"));
    expect(log.at(-1)).toEqual(["server", "lease.ended", "t-2", { user: "ana", node: "ana-mac", agent: "app" }]);
    leases.take(ben, "t-2", "web", "ben");
    expect(leases.renew(ben, [{ task: "t-3", fence }]).lost).toEqual([]);
  }));

  it("never waits for a removed Mac, nor says its work was cancelled", () => within(({ leases, clock }) => {
    leases.take(ana, "t-1", "app", "ana");
    clock.now += 10 * MINUTE;
    leases.sweep();
    leases.take(ana, "t-2", "app", "ana");
    leases.removed(ana);
    for (const task of ["t-1", "t-2"]) {
      expect(leases.stop("ana", task).outcome).toBe("unconfirmed");
      leases.allow("ana", task);
      expect(leases.stop("ana", task).outcome).toBe("unconfirmed");
      leases.allow("ana", task);
      // Another Mac has it now, and can be asked.
      leases.take(ben, task, "web", "ben");
      expect(leases.stop("ben", task).outcome).toBeNull();
    }
  }));

  it("is the requester's or the agent's owner's alone, and only they lift it", () => within(({ leases }) => {
    for (const [task, user] of [["t-1", "ana"], ["t-2", "cy"]] as const) {
      // Ana's agent, at Cy's request.
      const { fence } = leases.take(ana, task, "app", "cy");
      expect(thrown(() => leases.stop("ben", task))).toEqual(refused("not_yours"));
      expect(leases.stops(ana)).toEqual([]);
      leases.stop(user, task);
      leases.stopped(ana, task, fence, "cancelled");
      expect(thrown(() => leases.allow("ben", task))).toEqual(refused("not_yours"));
      leases.allow(user, task);
      expect(leases.take(ben, task, "web", "ben").fence).toBe(fence + 1);
    }
    expect(thrown(() => leases.allow("ana", "t-1"))).toEqual(refused("not_stopped"));
  }));

  it("stays the first requester's after another Mac takes the work over", () => within(({ leases, clock }) => {
    leases.take(ana, "t-1", "app", "carol");
    clock.now += 10 * MINUTE;
    leases.take(ben, "t-1", "web", "ben");
    expect(leases.stop("carol", "t-1")).toEqual({ task: "t-1", outcome: null });
    expect(leases.stops(ben)).toEqual([{ task: "t-1", fence: 2 }]);
  }));

  it("is the creator's to allow only when neither the requester nor the agent's owner can write", () => within(({ leases }) => {
    leases.take(ben, "t-1", "web", "ana");
    leases.stop("ana", "t-1");
    leases.stopped(ben, "t-1", 1, "cancelled");
    const allow = (user: string, able: string[]) => thrown(() => leases.allow(user, "t-1", "cy", (who) => able.includes(who)));
    expect(allow("cy", ["ana"])).toEqual(refused("not_yours"));
    expect(allow("cy", ["ben"])).toEqual(refused("not_yours"));
    expect(allow("dee", [])).toEqual(refused("not_yours"));
    expect(allow("cy", [])).toBeUndefined();
    expect(leases.take(ben, "t-1", "web", "ana").fence).toBe(2);
  }));
});
