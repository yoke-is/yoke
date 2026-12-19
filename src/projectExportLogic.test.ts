import { expect, it } from "vitest";
import { agreement, buildExport, loses, type LogEvent } from "./projectExportLogic";

const garden = { project: "p", name: "Garden", people: 2 };
const at = Date.UTC(2026, 11, 18);
const iso = new Date(at).toISOString();
const event = (seq: number, kind: string, ref: string, data: object, by = "u1", agent?: string): LogEvent => ({ seq, at, by, kind, ref, data, ...(agent && { agent }) });

it("keeps every task, comment, channel and message, under people's names", () => {
  const copy = JSON.parse(buildExport(garden, {
    tasks: [{ id: "t1", title: "Plant", status: "open", seq: 4 }],
    channels: [{ id: "general", name: "General", people: null }, { id: "c1", name: "Secret", people: ["u2"] }],
    members: [{ id: "u1", name: "Hana", role: "owner" }, { id: "u2", name: "Vera", role: "viewer" }],
    events: [
      event(1, "member", "u3", { role: "collaborator", name: "Gus" }, "relay"),
      event(2, "message", "general", { id: "m1", text: "hi" }, "u3"),
      event(3, "message", "c1", { id: "m2", text: "ask", to: { member: "u1", agent: "ash" } }, "u2"),
      event(4, "message", "c1", { id: "m3", text: "done", re: "m2" }, "u1", "ash"),
      event(5, "request", "c1", { id: "m2", state: "done" }),
      event(6, "comment", "t1", { text: "Soon" }, "u2"),
      event(7, "comment", "t1", { author: "Old", text: "From before", created_at: "2025-01-01T00:00:00Z", imported: true }),
    ],
  }, new Date(at)));
  expect(copy).toEqual({
    project: "Garden", saved_at: iso,
    people: [{ name: "Hana", role: "owner" }, { name: "Vera", role: "viewer" }],
    tasks: [{ id: "t1", title: "Plant", status: "open", comments: [{ by: "Vera", at: iso, text: "Soon" }, { by: "Old", at: "2025-01-01T00:00:00Z", text: "From before" }] }],
    channels: [
      { name: "General", only_for: null, messages: [{ id: "m1", by: "Gus", at: iso, text: "hi" }] },
      { name: "Secret", only_for: ["Vera"], messages: [
        { id: "m2", by: "Vera", at: iso, text: "ask", to: { agent: "ash", of: "Hana" }, request: "done" },
        { id: "m3", by: "Hana", agent: "ash", at: iso, text: "done", reply_to: "m2" },
      ] },
    ],
  });
});

it("counts the people who lose a project, and puts the projects in what is agreed to", () => {
  expect([0, 1, 4].map((people) => loses({ ...garden, people }))).toEqual(["Only you are in it", "1 other person loses it", "4 other people lose it"]);
  expect(agreement([])).toBe("I understand this deletes my account for good and can't be undone.");
  expect(agreement([garden])).toBe("I understand this deletes my account for good, erases this project for everyone in it, and can't be undone.");
});
