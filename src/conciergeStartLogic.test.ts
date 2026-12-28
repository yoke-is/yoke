import { describe, expect, it } from "vitest";
import { firstWait, notUp, startNote } from "./conciergeStartLogic";
import type { KitchenStatus } from "./logic";
import { turns, type ChatEvent } from "./thread";

const at = 1_000_000;
const lead = (over: object): KitchenStatus => ({ kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "idle", active: null, ...over }] }) as KitchenStatus;
const starting = lead({ state: "starting" });
const failed = lead({ state: "blocked", blocked: { kind: "startup", reason: "no check-in within 30 s" } });
const note = (over: Partial<Parameters<typeof startNote>[0]>) =>
  startNote({ name: "AD", status: starting, since: at, asked: at, now: at + 5_000, claude: "ready", host: true, ...over });

describe("a new project's Concierge", () => {
  it("is getting ready for the first minute, and keeps a message sent meanwhile", () => {
    for (const status of [starting, failed]) {
      expect(note({ status })).toEqual({ state: "getting", says: "AD is getting ready. Claude is starting in this project's folder. Your message is saved, and it answers as soon as it's ready." });
      expect(note({ status, asked: null })!.says).toContain("your message is kept until it can answer");
    }
    // Up, with the message on its way: the message's own line says so.
    expect(note({ status: lead({}) })).toBeNull();
    expect(note({ status: lead({}), asked: null, now: at + 90_000 })).toBeNull();
  });

  it("says why after a minute, with the one press that fixes it", () => {
    const late = (over: Partial<Parameters<typeof startNote>[0]>) => { const n = note({ now: at + 60_000, ...over })!; return [n.fix, n.says]; };
    expect(late({})).toEqual(["look", "AD is taking longer than a minute to start. Your message is saved."]);
    expect(late({ status: failed })).toEqual(["start", "AD didn't start. Claude opened, but never said it was ready. Your message is saved."]);
    expect(late({ status: failed, claude: "signed_out" })).toEqual(["sign_in", "Claude isn't signed in on this Mac, so AD can't answer. Your message is saved."]);
    expect(late({ status: lead({}), claude: "signed_out" })[0]).toBe("sign_in");
    expect(late({ status: failed, claude: "signed_out", signingIn: true })[1]).toContain("Finish signing in");
    expect(late({ status: failed, claude: "missing" })[0]).toBe("setup");
    expect(late({ status: lead({}) })).toEqual(["ask", "AD is up, but hasn't taken your message yet. Your message is saved."]);
    expect(late({ status: lead({}), taken: true })).toEqual(["ask", "AD is up, but hasn't answered yet."]);
    expect(late({ status: lead({ state: "busy" }) })[0]).toBe("look");
    for (const blocked of [{ reason: "Claude blocked, needs approval: Bash" }, { kind: "approval", reason: "Needs approval: Bash" }])
      expect(late({ status: lead({ state: "blocked", blocked }) })).toEqual(["look", "AD is up, but waits at a prompt on its screen. Your message is saved."]);
    for (const kind of ["unclaimed", "unconfirmed"])
      expect(note({ now: at + 60_000, status: lead({ state: "blocked", blocked: { kind, reason: "Claude stopped picking up tickets" } }) })).toMatchObject({ fix: "look", says: "AD is up, but isn't taking messages right now. Your message is saved.", details: "Claude stopped picking up tickets" });
    expect(late({ status: lead({ state: "paused", paused: "rate_limit" }) })[0]).toBe("look");
  });

  it("explains a program that closed as soon as Yoke has looked at Claude", () => {
    const status = lead({ state: "exited" });
    expect(note({ status, claude: null })!.state).toBe("getting");
    expect(note({ status })).toMatchObject({ state: "stuck", fix: "start" });
  });

  it("is getting ready, with no button, while its model changes", () => {
    for (const over of [{ state: "exited" }, { state: "blocked", blocked: { kind: "startup", reason: "no check-in" } }]) {
      expect(note({ status: lead({ ...over, changing: true }), now: at + 90_000 })).toEqual(note({}));
      expect(note({ status: lead(over), now: at + 90_000 })!.fix).toBe("start");
    }
  });

  it("offers to start it when starting it again left it closed, and not while that is under way", () => {
    const status = { kind: "concierge_down", message: "off" };
    expect(note({ status })).toMatchObject({ state: "stuck", fix: "start", says: "AD didn't start. Yoke tried to start it again, and couldn't. Your message is saved." });
    expect(note({ status, restarting: true })!.state).toBe("getting");
  });

  it("without a name of its own is the Concierge", () => {
    expect(note({ name: "Concierge" })!.says).toMatch(/^The Concierge is getting ready/);
    expect(note({ name: "Concierge", status: failed, claude: "signed_out", now: at + 60_000 })!.says).toContain("so the Concierge can't answer");
  });

  it("gives a guest no button", () => {
    expect(note({ status: failed, host: false, now: at + 90_000 })).toEqual({ state: "stuck", says: "AD hasn't started yet. The project's owner can start it from their Yoke. Your message is saved." });
  });

  it("is new until it has written something", () => {
    const sent = (id: string, more = {}) => ({ type: "sent", id, at, text: "Hi", to: "p", label: "AD", ...more }) as ChatEvent;
    const wait = (events: ChatEvent[]) => firstWait(events, turns(events), "p");
    expect(wait([])).toBeNull();
    expect(wait([sent("01A"), sent("01B", { at: at + 1 })])?.id).toBe("01A");
    expect(wait([sent("01A", { cook: "eng1" })])).toBeNull();
    expect(wait([sent("01A"), { type: "reply", id: "01A", at, file: "01A.md", seq: null, is_final: true, text: "Hello" }])).toBeUndefined();
    expect(wait([{ type: "posted", id: "x", at, file: "a.md", text: "Hello", by_concierge: true }])).toBeUndefined();
    // Yoke's own note is not the Concierge's.
    expect(wait([{ type: "posted", id: "x", at, file: "a.md", text: "Note" }, sent("01A")])?.id).toBe("01A");
  });

  it("knows a Concierge that hasn't come up", () => {
    expect([starting, failed, lead({ state: "exited" }), { kind: "preparing", message: "" }, { kind: "concierge_down", message: "" }, lead({ state: "blocked", blocked: { reason: "startup check-in never came" } })].map(notUp)).toEqual([true, true, true, true, true, true]);
    expect([undefined, "loading" as const, lead({}), lead({ state: "busy" }), { kind: "unreachable", message: "" }].map(notUp)).toEqual([false, false, false, false, false]);
  });
});
