import { describe, expect, it } from "vitest";
import { approvalText, auditRows, brokenText, linkText, type AuditEntry } from "./auditLogic";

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

  it("names the agent's owner once when the agent itself acted", () => {
    const [row] = auditRows({ broken_at: null, entries: [entry({ actor: { name: "dragon", kind: "agent" }, agent: "dragon", agent_owner: { name: "DROdio" } })] });
    expect(row.who).toBe("By dragon · DROdio's agent");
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
  });

  it("says where the log stops checking out", () => {
    expect(brokenText({ broken_at: null, entries: [] })).toBeNull();
    expect(brokenText({ broken_at: 2, entries: [entry({}), entry({}), entry({})] })).toMatch(/from entry 3 of 3/);
    expect(brokenText({ broken_at: 2, entries: [entry({}), entry({})] })).toMatch(/after its last entry/);
  });
});
