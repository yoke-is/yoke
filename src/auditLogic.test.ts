import { describe, expect, it } from "vitest";
import { approvalText, auditMarkdown, auditRows, brokenText, linkedMessage, linkText, type AuditEntry } from "./auditLogic";

const entry = (over: Partial<AuditEntry>): AuditEntry => ({
  id: "e", at: 1, project: "p", kind: "message", action: "DROdio asked dragon in p", actor: { name: "DROdio", kind: "person" },
  credential: "unknown", retention: "keep", prev: "", ...over,
});

describe("audit log rows", () => {
  it("shows newest first, with who acted, whose agent, who asked and who is Accountable", () => {
    const rows = auditRows({ broken_at: null, entries: [
      entry({ id: "a", at: 1 }),
      entry({ id: "b", at: 2, kind: "request", action: "Megan asked dragon", actor: { name: "Megan", kind: "person", id: "m1" }, agent: "dragon",
        agent_owner: { name: "DROdio" }, requester: "Megan", task: "task-ab12", first_asked_by: "Ana", accountable: "Ben", approval: { mode: "pending" }, credential: "subscription", link: "message:m2" }),
    ] });
    expect(rows.map((r) => r.id)).toEqual(["b", "a"]);
    expect(rows[0]).toMatchObject({
      action: "Megan asked dragon",
      who: "By Megan · Agent dragon (DROdio's agent) · Task: task-ab12 · First asked by: Ana · Accountable: Ben",
      terms: "Waiting for approval · Personal subscription",
      link: "Message m2",
    });
  });

  it("says Not known for what an entry doesn't say, as one from before entries said", () => {
    const [row] = auditRows({ broken_at: null, entries: [entry({ accountable: "DROdio" })] });
    expect(row.who).toBe("By DROdio · Task: Not known · First asked by: Not known · Accountable: DROdio");
  });

  it("dates an entry whose time was written in seconds as the day it happened", () => {
    const rows = auditRows({ broken_at: null, entries: [entry({ at: 1798239600 }), entry({ at: 1798239600123 })] });
    expect(rows.map((r) => new Date(r.at).toISOString())).toEqual(["2026-12-25T23:00:00.123Z", "2026-12-25T23:00:00.000Z"]);
  });

  it("spells a person recorded as drodio as DROdio, on screen and in the saved file", () => {
    const by = "drodio";
    const log = { broken_at: null, entries: [
      entry({ action: "drodio asked dragon in p", actor: { name: by, kind: "person" }, agent: "dragon", agent_owner: { name: by }, accountable: by, approval: { mode: "approved_by", name: by } }),
      entry({ actor: { name: "Megan", kind: "person" }, action: "Megan asked dragon", requester: by, first_asked_by: by, approval: { mode: "yolo", by } }),
    ] };
    const rows = auditRows(log);
    expect(rows[1]).toMatchObject({ action: "DROdio asked dragon", who: "By DROdio · Agent dragon (DROdio's agent) · Task: Not known · First asked by: Not known · Accountable: DROdio" });
    expect(rows[0].who).toBe("By Megan · Asked by DROdio · Task: Not known · First asked by: DROdio · Accountable: Not known");
    expect(JSON.stringify(rows) + auditMarkdown("Site", log, rows, () => "", 1)).not.toContain("drodio");
  });

  it("names the agent's owner once when the agent itself acted", () => {
    const [row] = auditRows({ broken_at: null, entries: [entry({ actor: { name: "dragon", kind: "agent" }, agent: "dragon", agent_owner: { name: "DROdio" } })] });
    expect(row.who).toBe("By dragon · DROdio's agent · Task: Not known · First asked by: Not known · Accountable: Not known");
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
    expect(roles({ kind: "bot", actor: dragon })).toEqual(["R dragon", "A Not known"]);
    expect(roles({ kind: "denial", action: "DROdio denied dragon working on this for Megan", agent: "dragon", requester: "Megan" })).toEqual(["R dragon", "A Not known"]);
    expect(roles({ kind: "notice", action: "Yoke told dragon in p", actor: { name: "Yoke", kind: "yoke" }, agent: "dragon", accountable: "DROdio" })).toEqual(["I dragon", "A DROdio"]);
    expect(roles({ kind: "agent_message", action: "dragon wrote to vale", actor: dragon, agent: "dragon", requester: "dragon" })).toEqual(["R dragon", "A Not known"]);
    expect(roles({ kind: "reaction" })).toEqual(["A Not known"]);
  });

  it("keeps the A when the log doesn't know who is Accountable, and says so in the copied words", () => {
    const e = entry({ agent: "dragon", accountable: "Not known" });
    expect(roles(e)).toEqual(["R dragon", "A Not known"]);
    const [row] = auditRows({ broken_at: null, entries: [e] });
    expect(row.whoRuns.at(-1)).toEqual({ text: "Not known", agents: false });
    expect(row.who).toBe("By DROdio · Agent dragon · Task: Not known · First asked by: Not known · Accountable: Not known");
  });

  it("gives no role to an agent an entry is only about", () => {
    const nova = { agent: "nova", requester: "Megan", link: "message:h1" };
    const ask = { ...nova, kind: "request", action: "Megan asked to add nova", actor: { name: "Megan", kind: "person" } };
    expect(roles(ask)).toEqual(["A Not known"]);
    expect(roles({ ...nova, kind: "approval", action: "DROdio approved adding nova for Megan" })).toEqual(["A Not known"]);
    expect(roles({ ...nova, kind: "denial", action: "DROdio denied adding nova for Megan" })).toEqual(["A Not known"]);
    expect(roles({ ...nova, kind: "withdrawal", action: "DROdio withdrew Megan's request to add nova" })).toEqual(["A Not known"]);
    // It says only why; the ask it links to says what it was.
    expect(roles(ask, { ...nova, kind: "withdrawal", action: "Withdrawn: Megan left the project" })).toEqual(["A Not known"]);
    expect(roles({ ...nova, kind: "denial", action: "DROdio denied their agent nova joining for Megan" })).toEqual(["A Not known"]);
    expect(roles({ kind: "join", action: "Bo brought their own agent nova, which runs on their Mac", agent: "nova" })).toEqual(["A Not known"]);
    expect(roles({ kind: "start", action: "Started nova on this Mac's node; Stop it ends it", agent: "nova" })).toEqual(["A Not known"]);
    expect(roles({ kind: "prompt", action: "prompt answered with option 1", actor: { name: "sous", kind: "agent" }, agent: "dragon" })).toEqual(["R sous", "A Not known"]);
    expect(roles({ kind: "prompt", action: "prompt left its screen", actor: dragon, agent: "dragon" })).toEqual(["A Not known"]);
    expect(roles({ kind: "notice", action: "Yoke told Concierge in p", actor: { name: "Yoke", kind: "yoke" }, agent: "Concierge" })).toEqual(["A Not known"]);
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
    expect(text).toContain("**DROdio asked dragon**\n  By Me\\*an \\[x\\](http://e) \\# Hi · Task: Not known · First asked by: Not known · Accountable: Not known · Approved by DROdio · \\#Launch · Message m1\n");
  });

  it("says where the log stops checking out", () => {
    expect(brokenText({ broken_at: null, entries: [] })).toBeNull();
    expect(brokenText({ broken_at: 2, entries: [entry({}), entry({}), entry({})] })).toMatch(/from entry 3 of 3/);
    expect(brokenText({ broken_at: 2, entries: [entry({}), entry({})] })).toMatch(/after its last entry/);
  });
});
