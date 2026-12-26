// A project deleted while Clerk is asked about someone joining it: every way in answers as a deleted room does.
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addresses, call, clerk, joinTeam, mockClerk, person, project, type Msg, type Someone } from "./projectFixture";

beforeEach(mockClerk);
afterEach(() => { vi.restoreAllMocks(); addresses.clear(); });

type Project = Awaited<ReturnType<typeof project>>;
type Ask = () => Promise<{ status: number; body: Msg }>;

const link = (reusable: boolean) => async (p: Project, who: Someone): Promise<Ask> => {
  const { body } = await p.rooms("POST", "/invites", { role: "collaborator", ...(reusable && { reusable: true }) });
  return () => call(who, "POST", `/api/rooms/${p.room}/redeem`, { invite: body.secret });
};
/** Each way in: makes what lets `who` in, and gives the request that uses it. */
const ways: Record<string, (p: Project, who: Someone) => Promise<Ask>> = {
  "a single-use link": link(false),
  "a secret link": link(true),
  "an email invite": async (p, who) => {
    expect((await p.invite(`${who.user}@example.com`)).status).toBe(201);
    return () => p.api(who, "POST", "/join", {});
  },
  "a domain": async (p, who) => {
    expect((await p.api(p.host, "POST", "/domains", { domain: "ibm.com", role: "collaborator" })).status).toBe(201);
    addresses.set(who.user, [{ id: "work", email_address: "ada@ibm.com", verification: { status: "verified", strategy: "email_code" } }]);
    return () => p.api(who, "POST", "/join", { domain: "ibm.com" });
  },
};

describe.each(Object.entries(ways))("joining by %s while the project is deleted", (_, make) => {
  it.each(["a project", "an older team's project"])("answers no_room for %s, and stores nothing", async (kind) => {
    const p = await project();
    const ada = await person("ada");
    const join = await make(p, ada);
    if (kind !== "a project") {
      await runInDurableObject(p.stub, (_, ctx) => void ctx.storage.sql.exec("DELETE FROM meta WHERE k = 'guest_scope'"));
      joinTeam("org_t", ada);
    }
    let open = () => {};
    clerk.gate = new Promise((done) => { open = done; });
    const before = clerk.asked;
    const joining = join();
    await vi.waitFor(() => expect(clerk.asked).toBe(before + 1));
    await runInDurableObject(p.stub, (room) => (room as unknown as { erase(): Promise<void> }).erase());
    open();
    expect(await joining).toEqual({ status: 404, body: { error: "no_room" } });
    const tables = await runInDurableObject(p.stub, (_, ctx) => ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE name IN ('people', 'members')").toArray());
    expect(tables).toEqual([]);
  });
});
