import { describe, expect, it } from "vitest";
import { firstWait, notUp, startNote } from "./conciergeStartLogic";
import type { KitchenStatus } from "./logic";
import { turns, type ChatEvent } from "./thread";

const at = 1_000_000;
const lead = (over: object): KitchenStatus => ({ kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "idle", active: null, ...over }] }) as KitchenStatus;
const starting = lead({ state: "starting" });
const failed = lead({ state: "blocked", blocked: { kind: "startup", reason: "No startup check-in within 30 seconds; the agent may be waiting at a popup." } });
const note = (over: Partial<Parameters<typeof startNote>[0]>) =>
  startNote({ name: "AD", status: starting, since: at, asked: at, now: at + 5_000, claude: "ready", host: true, canStart: true, ...over });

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

  it("where it can't be started again safely, gives no button and says what to do", () => {
    const stuck = (status: Parameters<typeof startNote>[0]["status"], canStart?: boolean | "unchecked") => { const n = note({ now: at + 60_000, status, canStart })!; return [n.fix, n.says]; };
    expect(stuck(failed, false)).toEqual([undefined, "AD didn't start. Claude opened, but never said it was ready. Your message is saved. It may be waiting at a one-time prompt: open its screen from Agents and answer it. If there is none, file a ticket from Help to get it started."]);
    for (const status of [lead({ state: "exited" }), { kind: "concierge_down", message: "off" }]) {
      const [fix, says] = stuck(status, false);
      expect(fix).toBeUndefined();
      expect(says).toMatch(/Your message is saved\. This version of Yoke can't start it again safely yet\. File a ticket from Help to get it started\.$/);
    }
    expect(stuck(failed, "unchecked")).toEqual([undefined, expect.stringMatching(/Yoke couldn't check whether it can start it again\. It will check again in a few seconds\.$/)]);
    expect(stuck(failed)).toEqual([undefined, "AD didn't start. Claude opened, but never said it was ready. Your message is saved."]);
    // Nothing promises that it goes on by itself once signed in.
    expect(note({ now: at + 60_000, status: failed, claude: "signed_out", signingIn: true, canStart: false })!.says).toBe("Finish signing in to Claude in the Terminal window. Your message is saved.");
  });

  it("is up when it is held in the middle of a turn, so it isn't started again", () => {
    for (const reason of ["sous's Claude is still in a turn it began before kitchen's update, so it can't take tickets yet. Kitchen restarts it on the delivery mod, with its conversation, when the turn ends.", "sous's Claude has a turn that was released or interrupted, and kitchen hasn't seen it end, so it can't restart sous on the delivery mod.", "sous's Claude started before kitchen's delivery mod, and kitchen left it running because its folder /s no longer exists. Recreate the folder and kitchen restarts it on the mod with its conversation, or run kitchen clock-out sous."]) {
      const status = lead({ state: "blocked", blocked: { kind: "startup", reason } });
      expect(notUp(status)).toBe(false);
      expect(note({ now: at + 60_000, status })).toMatchObject({ fix: "look", says: "AD is up, but isn't taking messages right now. Your message is saved." });
    }
  });

  it("explains a program that closed as soon as Yoke has looked at Claude", () => {
    const status = lead({ state: "exited" });
    expect(note({ status, claude: null })!.state).toBe("getting");
    expect(note({ status })).toMatchObject({ state: "stuck", fix: "start" });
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
