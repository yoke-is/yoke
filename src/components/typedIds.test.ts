// @vitest-environment happy-dom
import { memoryId } from "../memoryIdLogic";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bead } from "../boardLogic";
const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", view: "chat", mode: { kind: "view" }, joined: [] as unknown[], projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
const openBead = vi.fn();
vi.mock("../board", () => ({ openBead }));
const project = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const bead = (id: string, issue_type = "task"): Bead => ({ id, issue_type, title: id, description: "", status: "open", priority: 1, labels: ["size:S"], parent: null, assignee: null, dependencies: [], created_at: null, updated_at: null, closed_at: null });
beforeEach(() => { app.state.projects = [project]; openBead.mockClear(); });
afterEach(async () => {
 const { clearChatTask } = await import("./chatTaskPanel");
 clearChatTask();
 app.state.role="host";
 app.call.mockImplementation(async()=>null);
 const {chat}=await import("../chat");
 chat.beadReadPending.clear();
});
it("renders typed and stray canonical ids by looked-up kind, even inside bold prose", async () => {
 const { chat, noteBeads } = await import("../chat");
 const { chatView } = await import("./threadTestHelpers");
 const { chatTask } = await import("./chatTaskPanel");
 noteBeads("p", [bead("yoke-760w", "epic"), bead("yoke-760w.1")]);
 chat.threads.set("p", [{ type: "sent", id: "ask", at: 1, text: "Status", to: "p", label: "Concierge" }, { type: "reply", id: "ask", at: 2, file: "ask.md", seq: null, is_final: true, text: "**task-760w.1** belongs to epic-760w. Stray yoke-760w and yoke-760w.1. Unknown task-missing. `task-760w.1`" }] as never);
 const view = chatView(project as never);
 const pills = [...view.querySelectorAll<HTMLButtonElement>('[data-msg="ask#0"] .bead-pill')];
 expect(pills).toHaveLength(5);
 expect(pills.map(p=>p.textContent?.match(/(?:task|epic)-[\w.]+/)?.[0])).toEqual(["task-760w.1", "epic-760w", "epic-760w", "task-760w.1", "task-760w.1"]);
 expect(view.querySelector("strong .bead-pill")).not.toBeNull();
 expect(pills[1].querySelector("svg.epic-mark")).not.toBeNull();
 expect(pills[0].querySelector(".prio")?.textContent).toBe("P1");
 expect(view.textContent).toContain("Unknown task-missing");
 // One in backticks alone is the same pill, not code.
 expect(view.querySelector("code:not(.project-id)")).toBeNull();
 pills[0].click(); expect(chatTask(project.id)).toBe("yoke-760w.1");
 pills[1].click(); expect(chatTask(project.id)).toBe("yoke-760w");
 expect(openBead).not.toHaveBeenCalled();
});
/** Reply `text` in the project, as the chat draws it. */
async function reply(text: string) {
 const { chat } = await import("../chat");
 const { chatView } = await import("./threadTestHelpers");
 chat.threads.set("p", [{ type: "sent", id: "ask", at: 1, text: "Status", to: "p", label: "Concierge" }, { type: "reply", id: "ask", at: 2, file: "ask.md", seq: null, is_final: true, text }] as never);
 return chatView(project as never).querySelector<HTMLElement>('[data-msg="ask#0"] .reply-body .clamp-words')!;
}
const pillsIn = (el: Element) => [...el.querySelectorAll(".bead-pill")].map((p) => p.textContent!.replace(/\s+/g, " ").trim());
it("draws a reference alone in backticks as its pill, in prose, bold, lists, quotes and tables", async () => {
 const { noteBeads } = await import("../chat");
 const { chatTask } = await import("./chatTaskPanel");
 noteBeads("p", [bead("yoke-7o4cy", "epic"), bead("yoke-7o4cy.23")]);
 const want = "task-7o4cy.23 P1 S";
 for (const text of ["Claimed `task-7o4cy.23`, next.", "Claimed `yoke-7o4cy.23`.", "**`yoke-7o4cy.23`**", "**Claimed `task-7o4cy.23` now**", "- one\n- ` task-7o4cy.23 `", "> `task-7o4cy.23`", "## Next: `task-7o4cy.23`", "| Task |\n|---|\n| `task-7o4cy.23` |"]) {
  const el = await reply(text);
  expect(pillsIn(el), text).toEqual([want]);
  expect(el.querySelector("code, .code-copy"), text).toBeNull();
 }
 expect((await reply("**Filed (`task-7o4cy.23`) now**")).textContent).toMatch(/^Filed task-7o4cy\.23 ?P1 ?S now$/);
 expect((await reply("~~Filed (`task-7o4cy.23`) now~~")).textContent).toMatch(/^Filed task-7o4cy\.23 ?P1 ?S now$/);
 expect(pillsIn(await reply("Under `yoke-7o4cy`"))).toEqual(["epic-7o4cy P1 S"]);
 expect(pillsIn((await reply("## Filed (`task-7o4cy.23`)")).querySelector("h4.md-heading")!)).toEqual([want]);
 const el = await reply("Filed (`task-7o4cy.23`), see (`npm test`).");
 expect(el.textContent).toMatch(/^Filed task-7o4cy\.23 ?P1 ?S, see \(npm test\)\.$/);
 el.querySelector<HTMLButtonElement>(".bead-pill .pill-open")!.click();
 expect(chatTask("p")).toBe("yoke-7o4cy.23");
});
it("keeps commands, blocks, links, unknown ids and ones two tasks share as written", async () => {
 const { noteBeads } = await import("../chat");
 noteBeads("p", [bead("yoke-7o4cy.23"), bead("yoke-dup1"), bead("site-dup1")]);
 for (const text of ["`bd show yoke-7o4cy.23`", "`yoke-7o4cy.23 yoke-7o4cy.23`", "`yoke-7o4cy.23,`", "`(yoke-7o4cy.23)`", "`docs/yoke-7o4cy.23`", "`yoke-7o4cy.23.md`", "```\nyoke-7o4cy.23\n```", "[`yoke-7o4cy.23`](https://example.com/x)", "`task-nope`", "`task-dup1`", "`other-7o4cy.23`"]) {
  const el = await reply(text);
  expect(pillsIn(el), text).toEqual([]);
  expect(el.querySelector("code")?.textContent, text).toBe(text.replace(/^```\n|\n```$|^\[?`|`(?:\]\(.*)?$/g, ""));
 }
});
it("fills in a backticked reference once its task list arrives, for an invited person too", async () => {
 const { noteBeads, chat } = await import("../chat");
 for (const role of ["host", "guest"]) {
  app.state.role = role;
  chat.beadIds.delete("p");
  noteBeads("p", []);
  expect((await reply("Claimed `yoke-7o4cy.23`")).querySelector("code")?.textContent, role).toBe("yoke-7o4cy.23");
  noteBeads("p", [bead("yoke-7o4cy.23")]);
  expect(pillsIn(await reply("Claimed `yoke-7o4cy.23`")), role).toEqual(["task-7o4cy.23 P1 S"]);
  noteBeads("p", [{ ...bead("yoke-7o4cy.23"), priority: 2, labels: ["size:M"] }]);
  expect(pillsIn(await reply("Claimed `yoke-7o4cy.23`")), role).toEqual(["task-7o4cy.23 P2 M"]);
 }
});
it("renders typed memory and full message references as clickable pills", async () => {
 const { chat } = await import("../chat");
 const { chatView } = await import("./threadTestHelpers");
 const { resetMemory } = await import("./memoryView");
 resetMemory();
 app.call.mockResolvedValue([{key:"release-rule",text:"Release rule",priority:null,said:null}] as never);
 const id="01M9R1DFEHMFYJGSZP7BT3DPGM";
 chat.threads.set("p", [{ type:"sent",id,at:1,text:`See **mem-release-rule** and msg-${id}.`,to:"p",label:"Concierge" }] as never);
 chatView(project as never);
 await new Promise(resolve=>setTimeout(resolve,0));
 const view=chatView(project as never);
 expect(view.querySelector("strong .mem-pill")?.textContent).toBe(memoryId({ project: "p", source: "saved", storageId: "release-rule" }));
 expect(view.querySelector(".msg-pill")?.textContent).toBe("msg-BT3DPGM");
 resetMemory(); app.call.mockResolvedValue(null);
});

it("leaves unconfirmed hyphen memory references as prose for guests", async () => {
 const { chat }=await import("../chat");
 const { chatView }=await import("./threadTestHelpers");
 app.state.role="guest";
 try {
  chat.threads.set("p",[{type:"sent",id:"guest-memory",at:1,text:"mem-leak, mem-pool and explicit mem:known",to:"p",label:"Concierge"}] as never);
  const view=chatView(project as never);
  expect(view.textContent).toContain("mem-leak, mem-pool");
  expect([...view.querySelectorAll(".mem-pill")].map(p=>p.textContent)).toEqual([memoryId({ project: "p", source: "saved", storageId: "known" })]);
  expect(view.querySelector("button.mem-pill")).toBeNull();
 } finally { app.state.role="host"; }
});

it("waits for a fresh bead read before showing not-filed for a new typed alias", async () => {
 const { chat, noteBeads, loadBeadIds }=await import("../chat");
 const { chatView }=await import("./threadTestHelpers");
 noteBeads("p",[bead("yoke-old1")]);
 chat.threads.set("p",[{type:"sent",id:"new-task",at:1,text:"Make the board load faster on big projects",to:"p",label:"Concierge"},{type:"reply",id:"new-task",at:2,file:"new-task.md",seq:null,is_final:true,text:"Filed task-abcd."}] as never);
 let give!:(value:unknown)=>void;
 // Drawing the chat can also ask for the project's links: answer that, and hold the rest.
 app.call.mockImplementation(((command:string)=>command==="project_links"?Promise.resolve(null):new Promise(resolve=>{give=resolve;})) as never);
 const read=loadBeadIds("p",true);
 try {
  expect(chatView(project as never).querySelector(".not-filed")).toBeNull();
  give([bead("yoke-abcd")]); await read;
  const view=chatView(project as never);
  expect(view.querySelector(".not-filed")).toBeNull();
  expect(view.querySelector(".bead-pill")?.textContent).toContain("task-abcd");
 } finally { give([bead("yoke-abcd")]); await read; app.call.mockImplementation(async()=>null); }
 chat.threads.set("p",[{type:"sent",id:"missing-task",at:1,text:"Make the board load faster on big projects",to:"p",label:"Concierge"},{type:"reply",id:"missing-task",at:2,file:"missing-task.md",seq:null,is_final:true,text:"Filed task-efgh."}] as never);
 const missing=loadBeadIds("p",true); await missing;
 // A failed read is not evidence of an absent task.
 expect(chatView(project as never).querySelector(".not-filed")).toBeNull();
 app.call.mockResolvedValue([] as never);
 await loadBeadIds("p");
 expect(chatView(project as never).querySelector(".not-filed")).not.toBeNull();
 app.call.mockResolvedValue(null);
});
