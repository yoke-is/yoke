import { describe, expect, it } from "vitest";
import { closedUnsent, closedWhy, CLOSED_TITLE } from "./closedProjectLogic";

describe("a closed project's row", () => {
  it("says why it is closed and what opens it, in plain words", () => {
    expect(closedWhy({ id: "p", why: "signed_out", unsent: 0 })).toBe("Sign in with an account in this project to open it.");
    expect(closedWhy({ id: "p", why: "not_a_member", unsent: 0 })).toBe("The account you're signed in with isn't in this project. Sign in with one that is, or ask to be invited.");
    expect(closedWhy({ id: "p", why: "not_confirmed", unsent: 0 })).toBe("Checking that your account is in this project. Yoke keeps checking while this Mac is online.");
    expect(closedWhy({ id: "app-1", why: "record_unreadable", unsent: 0 })).toBe("Yoke can't read project-server/app-1.json in its data folder, so it can't tell where this project is kept. Restore that file from a backup to open it.");
  });

  it("says what becomes of unsent text, only when there is some", () => {
    expect(closedUnsent({ id: "p", why: "signed_out", unsent: 0 })).toBeNull();
    expect(closedUnsent({ id: "p", why: "signed_out", unsent: 1 })).toBe("Something you hadn't sent there is kept on this Mac until Yoke quits, and comes back when you can open the project.");
    expect(closedUnsent({ id: "p", why: "signed_out", unsent: 3 })).toBe("3 things you hadn't sent there are kept on this Mac until Yoke quits, and come back when you can open the project.");
  });

  it("never says host or owner", () => {
    const all = [CLOSED_TITLE, ...(["signed_out", "not_a_member", "not_confirmed", "record_unreadable"] as const).map((why) => closedWhy({ id: "p", why, unsent: 2 })), closedUnsent({ id: "p", why: "signed_out", unsent: 2 })];
    for (const words of all) expect(words).not.toMatch(/\b(host|owner)/i);
  });
});
