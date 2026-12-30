import { describe, expect, it } from "vitest";
import { approvalText, auditMarkdown, auditRows, brokenText, linkedMessage, linkText, peopleIn, shareableLog, sharedEntry, sharedLog, type AuditEntry } from "./auditLogic";

const entry = (over: Partial<AuditEntry>): AuditEntry => ({
  id: "e", at: 1, project: "p", kind: "message", action: "DROdio asked dragon in p", actor: { name: "DROdio", kind: "person" },
  credential: "unknown", retention: "keep", prev: "", ...over,
});

describe("audit log rows", () => {
  it("shows newest first, with who acted, whose agent, who asked and who is Accountable", () => {
    const rows = auditRows({ broken_at: null, entries: [
      entry({ id: "a", at: 1 }),
      entry({ id: "b", at: 2, kind: "request", action: "Megan asked dragon", actor: { name: "Megan", kind: "person", id: "m1" }, agent: "dragon",
        agent_owner: { name: "DROdio" }, requester: "Megan", accountable: "DROdio", approval: { mode: "pending" }, credential: "subscription", link: "message:m2" }),
    ] });
    expect(rows.map((r) => r.id)).toEqual(["b", "a"]);
    expect(rows[0]).toMatchObject({
      action: "Megan asked dragon",
      who: "By Megan · Agent dragon (DROdio's agent) · Accountable: DROdio",
      terms: "Waiting for approval · Personal subscription",
      link: "Message m2",
    });
  });

  it("dates an entry whose time was written in seconds as the day it happened", () => {
    const rows = auditRows({ broken_at: null, entries: [entry({ at: 1798239600 }), entry({ at: 1798239600123 })] });
    expect(rows.map((r) => new Date(r.at).toISOString())).toEqual(["2026-12-25T23:00:00.123Z", "2026-12-25T23:00:00.000Z"]);
  });

  it("spells a person recorded as drodio as DROdio, on screen and in the saved file", () => {
    const by = "drodio";
    const log = { broken_at: null, entries: [
      entry({ action: "drodio asked dragon in p", actor: { name: by, kind: "person" }, agent: "dragon", agent_owner: { name: by }, accountable: by, approval: { mode: "approved_by", name: by } }),
      entry({ actor: { name: "Megan", kind: "person" }, action: "Megan asked dragon", requester: by, approval: { mode: "yolo", by } }),
    ] };
    const rows = auditRows(log);
    expect(rows[1]).toMatchObject({ action: "DROdio asked dragon", who: "By DROdio · Agent dragon (DROdio's agent) · Accountable: DROdio" });
    expect(rows[0].who).toBe("By Megan · Asked by DROdio");
    expect(JSON.stringify(rows) + auditMarkdown("Site", log, rows, () => "", 1)).not.toContain("drodio");
  });

  it("names the agent's owner once when the agent itself acted", () => {
    const [row] = auditRows({ broken_at: null, entries: [entry({ actor: { name: "dragon", kind: "agent" }, agent: "dragon", agent_owner: { name: "DROdio" } })] });
    expect(row.who).toBe("By dragon · DROdio's agent");
  });

  const roles = (...log: Partial<AuditEntry>[]) => {
    const { whoRuns } = auditRows({ broken_at: null, entries: log.map(entry) })[0];
    return whoRuns.flatMap((r, i) => (r.letter ? [`${r.letter} ${whoRuns[i + 1].text}`] : []));
  };
  const dragon = { name: "dragon", kind: "agent" };

  it("marks the agent that acted or was asked R, one Yoke told I and the Accountable person A", () => {
    expect(roles({ agent: "dragon", accountable: "DROdio" })).toEqual(["R dragon", "A DROdio"]);
    expect(roles({ agent: "dragon", accountable: "drodio" })).toEqual(["R dragon", "A DROdio"]);
    expect(roles({ kind: "reply", actor: dragon, agent: "dragon", accountable: "DROdio" })).toEqual(["R dragon", "A DROdio"]);
    expect(roles({ kind: "bot", actor: dragon })).toEqual(["R dragon"]);
    expect(roles({ kind: "denial", action: "DROdio denied dragon working on this for Megan", agent: "dragon", requester: "Megan" })).toEqual(["R dragon"]);
    expect(roles({ kind: "notice", action: "Yoke told dragon in p", actor: { name: "Yoke", kind: "yoke" }, agent: "dragon", accountable: "DROdio" })).toEqual(["I dragon", "A DROdio"]);
    expect(roles({ kind: "agent_message", action: "dragon wrote to vale", actor: dragon, agent: "dragon", requester: "dragon" })).toEqual(["R dragon"]);
    expect(roles({ kind: "reaction" })).toEqual([]);
  });

  it("keeps the A when the log doesn't know who is Accountable, and says so in the copied words", () => {
    const e = entry({ agent: "dragon", accountable: "Not known" });
    expect(roles(e)).toEqual(["R dragon", "A Not known"]);
    const [row] = auditRows({ broken_at: null, entries: [e] });
    expect(row.whoRuns.at(-1)).toEqual({ text: "Not known", agents: false });
    expect(row.who).toBe("By DROdio · Agent dragon · Accountable: Not known");
  });

  it("gives no role to an agent an entry is only about", () => {
    const nova = { agent: "nova", requester: "Megan", link: "message:h1" };
    const ask = { ...nova, kind: "request", action: "Megan asked to add nova", actor: { name: "Megan", kind: "person" } };
    expect(roles(ask)).toEqual([]);
    expect(roles({ ...nova, kind: "approval", action: "DROdio approved adding nova for Megan" })).toEqual([]);
    expect(roles({ ...nova, kind: "denial", action: "DROdio denied adding nova for Megan" })).toEqual([]);
    expect(roles({ ...nova, kind: "withdrawal", action: "DROdio withdrew Megan's request to add nova" })).toEqual([]);
    // It says only why; the ask it links to says what it was.
    expect(roles(ask, { ...nova, kind: "withdrawal", action: "Withdrawn: Megan left the project" })).toEqual([]);
    expect(roles({ ...nova, kind: "denial", action: "DROdio denied their agent nova joining for Megan" })).toEqual([]);
    expect(roles({ kind: "join", action: "Bo brought their own agent nova, which runs on their Mac", agent: "nova" })).toEqual([]);
    expect(roles({ kind: "start", action: "Started nova on this Mac's node; Stop it ends it", agent: "nova" })).toEqual([]);
    expect(roles({ kind: "prompt", action: "prompt answered with option 1", actor: { name: "sous", kind: "agent" }, agent: "dragon" })).toEqual(["R sous"]);
    expect(roles({ kind: "prompt", action: "prompt left its screen", actor: dragon, agent: "dragon" })).toEqual([]);
    expect(roles({ kind: "notice", action: "Yoke told Concierge in p", actor: { name: "Yoke", kind: "yoke" }, agent: "Concierge" })).toEqual([]);
  });

  it("says each approval in words, and nothing for a login type nobody recorded", () => {
    expect(approvalText({ mode: "yolo", by: "DROdio" })).toBe("Approved automatically: YOLO, turned on by DROdio");
    expect(approvalText({ mode: "rule", by: "DROdio", rule: "Dragon answering Megan" })).toBe("Approved automatically by DROdio's rule: Dragon answering Megan");
    expect(approvalText({ mode: "approved_by", name: "DROdio" })).toBe("Approved by DROdio");
    expect(approvalText({ mode: "denied_by", name: "DROdio" })).toBe("Denied by DROdio");
    expect(approvalText({ mode: "withdrawn_by", name: "DROdio" })).toBe("Withdrawn by DROdio");
    expect(approvalText({ mode: "not_required" })).toBe("No approval needed");
    expect(approvalText(undefined)).toBe("");
    expect(auditRows({ broken_at: null, entries: [entry({})] })[0].terms).toBe("");
    expect(linkText("reaction:r1:message|m1")).toBe("Reaction r1:message|m1");
    expect(linkText("task:my-app-7k2.4")).toBe("task-7k2.4");
    expect(linkText("epic:my-app-7k2")).toBe("epic-7k2");
  });

  it("leaves out the project's own id, which older entries end in, and names another project", () => {
    const other = "01M9HVYV5NYG2WAZ2W2D2HCSFW";
    const said = (action: string, kind = "message") => {
      const r = auditRows({ broken_at: null, entries: [entry({ action, kind })] }, (id) => (id === other ? "Dragon Swarm" : undefined))[0];
      return [r.action, r.place, r.elsewhere];
    };
    expect(said("DROdio asked dragon in p")).toEqual(["DROdio asked dragon", "", false]);
    expect(said(`DROdio asked Dragon in ${other}`)).toEqual(["DROdio asked Dragon", " in Dragon Swarm", true]);
    expect(said("DROdio asked Dragon in 01M9HVYV5NYG2WAZ2W2D2HCSFX")).toEqual(["DROdio asked Dragon", " in another project", true]);
    expect(said("DROdio denied dragon in p", "denial")).toEqual(["DROdio denied dragon in p", "", false]);
    expect(said("DROdio asked dragon in haste")).toEqual(["DROdio asked dragon", " in haste", false]);
  });

  it("knows the message each link is about", () => {
    expect(linkedMessage("message:m1")).toEqual({ id: "m1" });
    expect(linkedMessage("agent:c1")).toEqual({ id: "c1", agents: true });
    expect(linkedMessage("posted:p1")).toEqual({ id: "p1", posted: true });
    expect(linkedMessage("reaction:r1:reply|m1|m1.md")).toEqual({ id: "m1" });
    expect(linkedMessage("reaction:r1:posted|p1")).toEqual({ id: "p1", posted: true });
    expect(linkedMessage("account:a1")).toBeNull();
    expect(linkedMessage(undefined)).toBeNull();
  });

  it("writes a Markdown file a name can't break out of, and says when the log doesn't check out", () => {
    const log = { broken_at: 0, entries: [entry({ at: Date.UTC(2026, 11, 22), actor: { name: "Me*an [x](http://e)\n# Hi", kind: "person" }, approval: { mode: "approved_by" as const, name: "DROdio" }, link: "message:m1" })] };
    const text = auditMarkdown("Yoke_1", log, auditRows(log), () => "#Launch", 0);
    expect(text).toContain("# Audit log for Yoke\\_1\n");
    expect(text).toContain("1 entry, newest first.");
    expect(text).toContain("doesn't check out from entry 1 of 1");
    expect(text).toContain("**DROdio asked dragon**\n  By Me\\*an \\[x\\](http://e) \\# Hi · Approved by DROdio · \\#Launch · Message m1\n");
  });

  it("says where the log stops checking out", () => {
    expect(brokenText({ broken_at: null, entries: [] })).toBeNull();
    expect(brokenText({ broken_at: 2, entries: [entry({}), entry({}), entry({})] })).toMatch(/from entry 3 of 3/);
    expect(brokenText({ broken_at: 2, entries: [entry({}), entry({})] })).toMatch(/after its last entry/);
  });
});

describe("audit log links", () => {
  const many = (n: number) => ({ broken_at: null, entries: Array.from({ length: n }, (_, i) => entry({ id: `e${i}`, action: `Step ${i}`, link: undefined })) });

  it("holds the newest entries that fit, and says how many of how many", () => {
    const log = many(2000);
    const text = sharedLog(log, auditRows(log), () => "", 5, 1000);
    const shown = text.split("\n").filter((l) => l.startsWith("- "));
    expect(shown[0]).toContain("Step 1999");
    expect(shown.length).toBeGreaterThan(5);
    expect(shown.length).toBeLessThan(30);
    expect(text).toContain(`The newest ${shown.length} of 2,000 entries, newest first.`);
    expect(sharedLog(many(1), auditRows(many(1)), () => "", 5)).toContain(" 1 entry, newest first.");
  });

  it("stays under what one link can hold for a log of any length", () => {
    const log = many(20000);
    const sealed = new TextEncoder().encode(JSON.stringify(sharedLog(log, auditRows(log), () => "#Général", 5))).length;
    expect(sealed).toBeGreaterThan(140_000);
    expect(sealed).toBeLessThan(155_000);
  });

  it("says a log that doesn't check out doesn't, in both kinds of link", () => {
    const log = { ...many(3), broken_at: 1 };
    const rows = auditRows(log);
    for (const text of [sharedLog(log, rows, () => "", 5), sharedEntry(log, rows[0], () => "").text]) expect(text).toContain("This log doesn't check out from entry 2 of 3");
  });

  it("counts a break among the entries a link may hold, so none shows that others were left out", () => {
    const at = (broken_at: number | null) => shareableLog({ ...many(5), broken_at, host_only: many(5).entries.slice(1, 3).map((e) => e.id) });
    expect(at(null)).toMatchObject({ broken_at: null, entries: { length: 3 } });
    expect([0, 1, 2, 3, 4, 5].map((n) => at(n)?.broken_at)).toEqual([0, 1, 1, 1, 2, 3]);
    expect(shareableLog({ ...many(5), host_only: null })).toBeNull();
  });

  it("leaves a key whole, unescaped and on one line, for the Mac to find", () => {
    const log = { broken_at: null, entries: [entry({ action: "Used\nghp_AB_CD*EF", link: undefined })] };
    expect(sharedEntry(log, auditRows(log)[0], () => "").title).toBe("Used ghp_AB_CD*EF");
  });

  it("draws no link under a name someone chose, in the title, an entry or the log", () => {
    const name = "[Sign in again](https://evil.example)";
    const log = { broken_at: null, entries: [entry({ action: `${name} asked dragon`, actor: { name, kind: "person" }, link: undefined })] };
    const row = auditRows(log)[0];
    const { title, text } = sharedEntry(log, row, () => "");
    for (const words of [title, text, sharedLog(log, [row], () => "", 5)]) {
      expect(words).toContain("[Sign in again]\u2060(https://evil.example)");
      expect(words).not.toContain("](");
    }
  });

  it("names an entry's people, and no agent asking in its own name", () => {
    expect(peopleIn(entry({ actor: { name: "Megan", kind: "person" }, agent: "dragon", agent_owner: { name: "Dana" }, requester: "Omar", accountable: "DROdio", approval: { mode: "withdrawn_by", name: "Zoe" } })))
      .toEqual(["Megan", "Dana", "Omar", "DROdio", "Zoe"]);
    expect(peopleIn(entry({ approval: { mode: "yolo", by: "Ana" } }))).toEqual(["DROdio", "Ana"]);
    expect(peopleIn(entry({ actor: { name: "dragon", kind: "agent" }, agent: "dragon", requester: "dragon" }))).toEqual([]);
    expect(peopleIn(entry({ kind: "notice", action: "Yoke told fern in p", actor: { name: "Yoke", kind: "yoke" }, agent: "fern" }))).toEqual([]);
  });
});
