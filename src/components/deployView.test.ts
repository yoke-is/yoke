// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
vi.mock("../app", () => ({ call: vi.fn(), lastBuildView: () => "board", render: vi.fn(), setView: vi.fn(), swarmPreparing: vi.fn(() => false), state: { status: new Map() } }));
vi.mock("../chat", () => ({ sendMessage: vi.fn(), threadTurns: vi.fn(() => []) }));
vi.mock("./chatView", () => ({ showInChat: vi.fn() }));
vi.mock("./sitePreview", () => ({ sitePreview: vi.fn(() => null), firstDeploy: () => null, reloadPreview: vi.fn() }));
vi.mock("./composer", () => ({ writeRequest: vi.fn() }));
vi.mock("./starterCi", () => ({ starterCi: () => null, reloadCi: vi.fn() }));
vi.mock("./knightwatchAsk", () => ({ knightwatchAsk: () => null, reloadAsk: vi.fn() }));
vi.mock("./shippingStats", () => ({ shippingSection: () => null, reloadShipping: vi.fn() }));
vi.mock("./mergeQueue", () => ({ mergeQueueSection: () => null, queuedNumbers: () => new Set() }));
import { conciergeReply, discoveryView, deployView, knightwatchSection, NOTE_POLL_MS } from "./deployView";
import { call, render, setView, swarmPreparing } from "../app";
import { onUsed } from "../called";
import { sendMessage, threadTurns } from "../chat";
import { showInChat } from "./chatView";
import type { Turn } from "../thread";
import { sitePreview } from "./sitePreview";
import type { Project } from "../logic";
const project = { id: "search", name: "Search" } as Project;
afterEach(() => vi.clearAllMocks());
it("keeps deployment candidates and errors separate from any live claim", () => {
 const view = discoveryView(project, { loading: false, sending: false, sent: false, error: "Offline", value: { repository: "hooli/search", methods: [{name:"Vercel",evidence:"Check run: Vercel preview",candidate:true}], instructions: "Run the internal release playbook.", warnings:["Checks unavailable"], needs_instructions:false } }, vi.fn());
 expect(view.textContent).toContain("Candidate");
 expect(view.textContent).toContain("previous inspection");
 expect(view.textContent).toContain("Checks unavailable");
 expect(view.querySelector(".deploy-note-body")?.textContent).toBe("Run the internal release playbook.");
 expect(view.querySelector("h2")?.textContent).toBe("How the Search project ships");
 expect(view.textContent).toContain("Check run: Vercel preview");
 expect(view.querySelector(".deploy-document")).toBeNull();
});
it("puts its single documentation action above deployment details, leaving the breadcrumb to the app bar", () => {
 const value = { repository: "hooli/search", methods: [], instructions: null, warnings: ["Checks unavailable"], needs_instructions: true };
 const view = discoveryView(project, { loading: false, sending: false, sent: false, value }, vi.fn());
 const header = view.querySelector("header")!;
 expect(view.querySelector('nav[aria-label="Breadcrumb"]')).toBeNull();
 expect(header.querySelector("h2")?.textContent).toBe("Document how the Search project ships");
 const actions = view.querySelectorAll(".deploy-document");
 expect(actions).toHaveLength(1);
 expect(header.contains(actions[0])).toBe(true);
 expect(actions[0].textContent).toBe("Ask Concierge to document deployment");
 expect(view.textContent).not.toMatch(/How this project ships|Recent GitHub evidence|The Concierge can investigate/);
});
it("hands the head's checks to the preview, and none while nothing is loaded", () => {
 const head_checks = { sha: "a".repeat(40), state: "failing" as const, failing: ["test"], pending: [] };
 discoveryView(project, { loading: false, sending: false, sent: false, value: { repository: "hooli/search", methods: [], instructions: null, warnings: [], needs_instructions: false, head_checks } }, vi.fn());
 expect(sitePreview).toHaveBeenLastCalledWith(project, head_checks);
 discoveryView(project, { loading: true, sending: false, sent: false }, vi.fn());
 expect(sitePreview).toHaveBeenLastCalledWith(project, undefined);
});
it("asks the project's Concierge once and switches to Chat only after sending succeeds", async () => {
 let resolve!: (v: boolean) => void;
 vi.mocked(sendMessage).mockReturnValue(new Promise(r => { resolve = r; }));
 const state = {loading:false,sending:false,sent:false,value:{repository:null,methods:[],instructions:null,warnings:[],needs_instructions:true}};
 const view = discoveryView(project,state,vi.fn());
 const ask = view.querySelector<HTMLButtonElement>(".deploy-document")!;
 ask.click(); ask.click();
 expect(sendMessage).toHaveBeenCalledTimes(1);
 expect(sendMessage).toHaveBeenCalledWith(project, expect.stringContaining(".yoke/deploy.md"));
 expect(setView).not.toHaveBeenCalled();
 resolve(true); await vi.waitFor(()=>expect(setView).toHaveBeenCalledWith("chat"));
 expect(state.sent).toBe(true);
 const sent = discoveryView(project, state, vi.fn());
 expect(sent.querySelector(".deploy-document")).toBeNull();
 const chat = sent.querySelector<HTMLButtonElement>(".deploy-chat-link")!;
 expect(chat.textContent).toBe("View request in Chat");
 chat.click();
 expect(setView).toHaveBeenCalledTimes(2);
 expect(sendMessage).toHaveBeenCalledTimes(1);
});
it("opens Chat at the newest request, once sent and from the link, whichever agent it went to, and never at another message", async () => {
 vi.mocked(sendMessage).mockResolvedValue(true);
 const state = {loading:false,sending:false,sent:false,value:{repository:null,methods:[],instructions:null,warnings:[],needs_instructions:true}};
 discoveryView(project,state,vi.fn()).querySelector<HTMLButtonElement>(".deploy-document")!.click();
 await vi.waitFor(()=>expect(state.sending).toBe(false));
 expect(setView).toHaveBeenCalledWith("chat");
 const text = vi.mocked(sendMessage).mock.calls[0][1];
 const turn = (id: string, more: Partial<Turn> = {}): Turn => ({ id, at: 1, text, to: project.id, label: "AD", replies: [], answered: false, author: { name: "Dana", role: "host" }, ...more });
 const press = () => discoveryView(project,state,vi.fn()).querySelector<HTMLButtonElement>(".deploy-chat-link")!.click();
 vi.mocked(threadTurns).mockReturnValue([turn("old"), turn("cancelled", { cancelled: true }), turn("later", { text: "Thanks" })]);
 press();
 vi.mocked(threadTurns).mockReturnValue([turn("old"), turn("agent", { cook: "finch" })]);
 press();
 expect(vi.mocked(showInChat).mock.calls).toEqual([[project.id, "cancelled"], [project.id, "agent"]]);
 // Sending it goes there too.
 state.sent = false;
 discoveryView(project,state,vi.fn()).querySelector<HTMLButtonElement>(".deploy-document")!.click();
 await vi.waitFor(()=>expect(state.sending).toBe(false));
 expect(vi.mocked(showInChat).mock.calls.slice(2)).toEqual([[project.id, "agent"]]);
 expect(setView).toHaveBeenCalledTimes(1);
 vi.mocked(threadTurns).mockReturnValue([]);
});
it("renders a failed request without claiming the file was written", async () => {
 vi.mocked(sendMessage).mockResolvedValue(false);
 const state = {loading:false,sending:false,sent:false,value:{repository:null,methods:[],instructions:null,warnings:[],needs_instructions:true}};
 discoveryView(project,state,vi.fn()).querySelector<HTMLButtonElement>(".deploy-document")!.click();
 await vi.waitFor(()=>expect(state.sending).toBe(false));
 expect(state.sent).toBe(false);
 expect(discoveryView(project,state,vi.fn()).textContent).toContain("request was not sent");
 expect(setView).not.toHaveBeenCalled();
});
it("loads each project independently and refreshes without reusing another project's evidence", async () => {
 vi.mocked(call).mockResolvedValue({ repository:null,methods:[],instructions:null,warnings:[],needs_instructions:true });
 deployView({...project,id:"one"}); deployView({...project,id:"two"});
 await vi.waitFor(()=>expect(call).toHaveBeenCalledTimes(2));
 expect(call).toHaveBeenCalledWith("deploy_inspect",{id:"two"});
 const view = deployView({...project,id:"one"});
 view.querySelector<HTMLButtonElement>(".deploy-refresh")!.click();
 expect(call).toHaveBeenCalledTimes(3);
});

it("does not trigger a nested render while constructing the first Deploy view", async () => {
 vi.mocked(call).mockResolvedValue({repository:null,methods:[],instructions:null,warnings:[],needs_instructions:true});
 deployView({...project,id:"first-load-render"});
 expect(render).not.toHaveBeenCalled();
 await vi.waitFor(()=>expect(call).toHaveBeenCalledWith("deploy_inspect",{id:"first-load-render"}));
 expect(render).toHaveBeenCalled();
});
it("allows another documentation request after a refresh still finds no deployment note", async () => {
 const p = {...project,id:"retry-documentation"};
 vi.mocked(call).mockResolvedValue({repository:null,methods:[],instructions:null,warnings:[],needs_instructions:true});
 vi.mocked(sendMessage).mockResolvedValue(true);
 deployView(p);
 await vi.waitFor(()=>expect(deployView(p).querySelector(".deploy-document")).not.toBeNull());
 deployView(p).querySelector<HTMLButtonElement>(".deploy-document")!.click();
 await vi.waitFor(()=>expect(deployView(p).textContent).toContain("View request in Chat"));
 deployView(p).querySelector<HTMLButtonElement>(".deploy-refresh")!.click();
 await vi.waitFor(()=>expect(deployView(p).textContent).toContain("Ask Concierge to document deployment"));
 deployView(p).querySelector<HTMLButtonElement>(".deploy-document")!.click();
 expect(sendMessage).toHaveBeenCalledTimes(2);
});
it("counts the documentation request as a message once it went", async () => {
 const count = vi.fn();
 onUsed(count);
 const ask = () => discoveryView(project, state, () => {}).querySelector<HTMLButtonElement>(".deploy-document")!.click();
 const state = { loading:false, sending:false, sent:false, value:{ repository:null,methods:[],instructions:null,warnings:[],needs_instructions:true } };
 vi.mocked(sendMessage).mockResolvedValueOnce(false);
 ask();
 await vi.waitFor(()=>expect(state.sending).toBe(false));
 expect(count).not.toHaveBeenCalled();
 vi.mocked(sendMessage).mockResolvedValueOnce(true);
 ask();
 await vi.waitFor(()=>expect(state.sent).toBe(true));
 expect(count.mock.calls).toEqual([["message_sent"]]);
 onUsed(null);
});
it("does not overlap a documentation request with an inspection", async () => {
 const p = {...project,id:"serial-documentation"};
 const empty = {repository:null,methods:[],instructions:null,warnings:[],needs_instructions:true};
 vi.mocked(call).mockResolvedValue(empty);
 deployView(p);
 await vi.waitFor(()=>expect(deployView(p).querySelector(".deploy-document")).not.toBeNull());
 let finishRead!: (v: typeof empty) => void;
 vi.mocked(call).mockReturnValueOnce(new Promise(r=>{finishRead=r;}));
 deployView(p).querySelector<HTMLButtonElement>(".deploy-refresh")!.click();
 const duringRead = deployView(p).querySelector<HTMLButtonElement>(".deploy-document")!;
 expect(duringRead.disabled).toBe(true);
 duringRead.click(); expect(sendMessage).not.toHaveBeenCalled();
 finishRead(empty);
 await vi.waitFor(()=>expect(deployView(p).querySelector<HTMLButtonElement>(".deploy-refresh")!.disabled).toBe(false));
 let finishSend!: (v:boolean)=>void;
 vi.mocked(sendMessage).mockReturnValueOnce(new Promise(r=>{finishSend=r;}));
 deployView(p).querySelector<HTMLButtonElement>(".deploy-document")!.click();
 expect(deployView(p).querySelector<HTMLButtonElement>(".deploy-refresh")!.disabled).toBe(true);
 finishSend(true);
 await vi.waitFor(()=>expect(deployView(p).textContent).toContain("View request in Chat"));
 expect(sendMessage).toHaveBeenCalledTimes(1);
});
it("shows a saved Knightwatch verdict with its blocking probes, and a moved head as stale, never approved", () => {
 const base = { repository: "hooli/search", methods: [], instructions: null, warnings: [], needs_instructions: false };
 const view = discoveryView(project, { loading: false, sending: false, sent: false, value: { ...base, knightwatch: [
  { pr: 131, state: "changes_requested", reviewed_sha: "c92d8104e1", at: "2026-12-14T09:12:00Z", current_head: "c92d8104e1", stale: false, unchecked: false, reasons: ["The final editor requested changes."], probes: ["The session token reaches the query log."] },
  { pr: 129, state: "approved", reviewed_sha: "a18e490b77", at: "2026-12-13T17:40:00Z", current_head: "f03b2c19d4", stale: true, unchecked: false, reasons: [], probes: [] },
  { pr: 127, state: "failed", reviewed_sha: "77d01e2a9c", at: "t", current_head: null, stale: false, unchecked: false, reasons: ["Missing accepted output for aggregator."], probes: [] },
 ] } }, vi.fn());
 const row = (pr: number) => view.querySelector(`[data-pr="${pr}"]`)!;
 expect(row(131).querySelector(".deploy-kw-state")?.textContent).toBe("Changes requested");
 expect(row(131).textContent).toContain("Reviewed c92d810");
 expect(row(131).querySelector(".deploy-kw-probes")?.textContent).toBe("The session token reaches the query log.");
 expect(row(131).querySelector(".deploy-kw-probes-label")?.textContent).toBe("Blocking probes");
 expect(row(129).querySelector(".deploy-kw-probes-label")).toBeNull();
 expect(row(129).querySelector(".deploy-kw-state")?.textContent).toBe("Stale");
 expect(row(129).textContent).toContain("now at f03b2c1");
 expect(row(127).querySelector(".deploy-kw-state")?.textContent).toBe("Review failed");
 expect(row(127).textContent).toContain("Missing accepted output");
 expect(view.textContent).not.toMatch(/Approved(?! at)/);
});
it("shows a verdict it couldn't check against the open pull requests as Unchecked, not Approved", () => {
 const view = knightwatchSection([{ pr: 9, state: "approved", reviewed_sha: "a18e490b77", at: "", current_head: null, stale: false, unchecked: true, reasons: [], probes: [] }])!;
 expect(view.querySelector(".deploy-kw-state")?.textContent).toBe("Unchecked");
 expect(view.textContent).toContain("Couldn't check");
});
it("still shows what to fix on an unchecked verdict that asked for changes", () => {
 const view = knightwatchSection([{ pr: 9, state: "changes_requested", reviewed_sha: "a18e490b77", at: "t", current_head: null, stale: false, unchecked: true, reasons: [], probes: ["Leaks."] }])!;
 expect(view.querySelector(".deploy-kw-state")?.textContent).toBe("Unchecked");
 expect(view.querySelector(".deploy-kw-probes")?.textContent).toBe("Leaks.");
});
it("leaves out a missing review time rather than a dangling separator", () => {
 const view = knightwatchSection([{ pr: 9, state: "failed", reviewed_sha: "a18e490b77", at: "", current_head: "a18e490b77", stale: false, unchecked: false, reasons: ["x"], probes: [] }])!;
 expect(view.querySelector("li > p")?.textContent).toBe("Reviewed a18e490");
});
it("draws no Knightwatch section when nothing is saved", () => {
 expect(knightwatchSection([])).toBeNull();
});

it("shows the Concierge's note in the tab once it is written, without a Refresh, reading only the note meanwhile", async () => {
 vi.useFakeTimers();
 try {
  const p = {...project,id:"note-arrives"};
  const empty = {repository:"hooli/search",methods:[],instructions:null,warnings:["The deployment note could not be read.","GitHub releases could not be read."],needs_instructions:true};
  let written: string | null = null;
  vi.mocked(call).mockImplementation(async (cmd: string) => (cmd === "deploy_note_read" ? written : empty) as never);
  vi.mocked(sendMessage).mockResolvedValue(true);
  deployView(p);
  await vi.waitFor(()=>expect(deployView(p).querySelector(".deploy-document")).not.toBeNull());
  deployView(p).querySelector<HTMLButtonElement>(".deploy-document")!.click();
  await vi.waitFor(()=>expect(setView).toHaveBeenCalledWith("chat"));
  const inspects = () => vi.mocked(call).mock.calls.filter(([cmd]) => cmd === "deploy_inspect").length;
  const before = inspects();
  await vi.advanceTimersByTimeAsync(NOTE_POLL_MS);
  expect(deployView(p).querySelector(".deploy-note-body")).toBeNull();
  expect(call).toHaveBeenCalledWith("deploy_note_read",{id:"note-arrives"});
  written = "Ships through the release workflow.";
  await vi.advanceTimersByTimeAsync(NOTE_POLL_MS);
  expect(deployView(p).querySelector(".deploy-note-body")?.textContent).toBe("Ships through the release workflow.");
  // The note's own warning from when the tab opened is no longer true; the others stand.
  expect(deployView(p).textContent).not.toContain("The deployment note could not be read.");
  expect(deployView(p).textContent).toContain("GitHub releases could not be read.");
  // The wait reads the note alone: GitHub discovery isn't run again for it.
  expect(inspects()).toBe(before);
  const reads = vi.mocked(call).mock.calls.length;
  await vi.advanceTimersByTimeAsync(NOTE_POLL_MS * 3);
  expect(vi.mocked(call).mock.calls.length).toBe(reads);
 } finally { vi.useRealTimers(); }
});
it("lets the person write the note, and shows it after saving", async () => {
 const p = {...project,id:"note-by-hand"};
 const empty = {repository:null,methods:[],instructions:null,warnings:[],needs_instructions:true};
 let saved: string | null = null;
 vi.mocked(call).mockImplementation(async (cmd: string, a?: unknown) => {
  if (cmd === "deploy_note_save") { saved = (a as {text:string}).text; return null; }
  return saved ? {...empty,instructions:saved,needs_instructions:false} : empty;
 });
 deployView(p);
 await vi.waitFor(()=>expect(deployView(p).querySelector(".deploy-note-text")).not.toBeNull());
 const box = deployView(p).querySelector<HTMLTextAreaElement>(".deploy-note-text")!;
 box.value = "  Ships through https://github.com/hooli/search/actions/workflows/release.yml  ";
 box.dispatchEvent(new Event("input"));
 deployView(p).querySelector<HTMLButtonElement>(".deploy-note-save")!.click();
 await vi.waitFor(()=>expect(deployView(p).querySelector(".deploy-note-body")?.textContent).toBe("Ships through https://github.com/hooli/search/actions/workflows/release.yml"));
 expect(call).toHaveBeenCalledWith("deploy_note_save",{id:"note-by-hand",text:"Ships through https://github.com/hooli/search/actions/workflows/release.yml"});
});
it("says why a typed note couldn't be saved, and keeps it", async () => {
 const p = {...project,id:"note-refused"};
 const empty = {repository:null,methods:[],instructions:null,warnings:[],needs_instructions:true};
 vi.mocked(call).mockImplementation(async (cmd: string) => { if (cmd === "deploy_note_save") throw { message: "Couldn't write .yoke/deploy.md: the project already has one." }; return empty; });
 deployView(p);
 await vi.waitFor(()=>expect(deployView(p).querySelector(".deploy-note-text")).not.toBeNull());
 const box = deployView(p).querySelector<HTMLTextAreaElement>(".deploy-note-text")!;
 box.value = "Ships by hand"; box.dispatchEvent(new Event("input"));
 deployView(p).querySelector<HTMLButtonElement>(".deploy-note-save")!.click();
 await vi.waitFor(()=>expect(deployView(p).querySelector("[role=alert]")?.textContent).toContain("already has one"));
 expect(deployView(p).querySelector<HTMLTextAreaElement>(".deploy-note-text")!.value).toBe("Ships by hand");
});
it("stops looking for the note when everything is stopped", async () => {
 vi.useFakeTimers();
 const { stop } = await import("../stop");
 const was = stop.state;
 try {
  const p = {...project,id:"note-stopped"};
  vi.mocked(call).mockResolvedValue({repository:null,methods:[],instructions:null,warnings:[],needs_instructions:true});
  vi.mocked(sendMessage).mockResolvedValue(true);
  deployView(p);
  await vi.waitFor(()=>expect(deployView(p).querySelector(".deploy-document")).not.toBeNull());
  deployView(p).querySelector<HTMLButtonElement>(".deploy-document")!.click();
  await vi.waitFor(()=>expect(setView).toHaveBeenCalledWith("chat"));
  stop.state = { stopped: true } as typeof stop.state;
  const reads = vi.mocked(call).mock.calls.length;
  await vi.advanceTimersByTimeAsync(NOTE_POLL_MS * 3);
  expect(vi.mocked(call).mock.calls.length).toBe(reads);
 } finally { stop.state = was; vi.useRealTimers(); }
});
const note = (text: string) => ({repository:null,methods:[],instructions:text,warnings:[],needs_instructions:false});
const asked = (over: Partial<Turn> = {}): Turn => ({ id:"m1", at:1, to:"search", label:"Concierge", answered:true, author:{role:"host",name:""} as Turn["author"],
 text:"", replies:[{key:"r1",at:2,isFinal:true,text:"It ships through [the release workflow](https://github.com/hooli/search/actions/workflows/release.yml)."}], ...over });
it("shows the Concierge's final reply to the documentation request, with links that open in the browser", async () => {
 const request = vi.mocked(sendMessage).mockResolvedValue(false);
 discoveryView(project,{loading:false,sending:false,sent:false,value:{repository:null,methods:[],instructions:null,warnings:[],needs_instructions:true}},vi.fn()).querySelector<HTMLButtonElement>(".deploy-document")!.click();
 const text = request.mock.calls[0][1] as string;
 const reply = { ...asked({ text }), replies:[{key:"p",at:2,isFinal:false,text:"Looking at the workflows"}, ...asked().replies] };
 vi.mocked(threadTurns).mockReturnValue([reply, asked({ id:"m2", text:"Something else", replies:[{key:"x",at:3,isFinal:true,text:"Not this"}] })]);
 const view = discoveryView(project,{loading:false,sending:false,sent:false,value:{repository:null,methods:[],instructions:null,warnings:[],needs_instructions:true}},vi.fn());
 const section = view.querySelector<HTMLElement>(".deploy-reply")!;
 expect(section.textContent).toContain("It ships through the release workflow.");
 expect(section.textContent).not.toContain("Looking at");
 const link = section.querySelector<HTMLElement>("a[data-href]")!;
 expect(link.dataset.href).toBe("https://github.com/hooli/search/actions/workflows/release.yml");
 vi.mocked(call).mockResolvedValue(null);
 link.click();
 expect(call).toHaveBeenCalledWith("open_url",{url:"https://github.com/hooli/search/actions/workflows/release.yml"});
 // Another project's request, a cancelled one, one to a cook and one not answered yet show nothing.
 for (const t of [asked({text,to:"other"}), asked({text,cancelled:true}), asked({text,cook:"sam"}), asked({text,replies:[]})]) expect(conciergeReply([t],"search")).toBeNull();
 vi.mocked(threadTurns).mockReturnValue([]);
});
it("shows the saved note's links working", () => {
 const view = discoveryView(project,{loading:false,sending:false,sent:false,value:note("Ships via https://github.com/hooli/search/releases\n")},vi.fn());
 expect(view.querySelector<HTMLElement>(".deploy-note-body a[data-href]")?.dataset.href).toBe("https://github.com/hooli/search/releases");
});
it("edits a saved note in place of the one shown, and Undo puts the old one back", async () => {
 const p = {...project,id:"note-edit"};
 let file: string | null = "Ships by hand\n";
 vi.mocked(call).mockImplementation(async (cmd: string, a?: unknown) => {
  const x = a as {text:string; previous?:string};
  if (cmd === "deploy_note_save") { file = x.text ? `${x.text}\n` : null; return null; }
  return file ? note(file) : {...note(""),instructions:null,needs_instructions:true};
 });
 deployView(p);
 await vi.waitFor(()=>expect(deployView(p).querySelector(".deploy-note-edit")).not.toBeNull());
 deployView(p).querySelector<HTMLButtonElement>(".deploy-note-edit")!.click();
 const box = deployView(p).querySelector<HTMLTextAreaElement>(".deploy-note-text")!;
 expect(box.value).toBe("Ships by hand");
 box.value = "Ships through the release workflow"; box.dispatchEvent(new Event("input"));
 deployView(p).querySelector<HTMLButtonElement>(".deploy-note-save")!.click();
 await vi.waitFor(()=>expect(deployView(p).querySelector(".deploy-note-body")?.textContent).toBe("Ships through the release workflow"));
 expect(call).toHaveBeenCalledWith("deploy_note_save",{id:"note-edit",text:"Ships through the release workflow",previous:"Ships by hand\n"});
 deployView(p).querySelector<HTMLButtonElement>(".deploy-note-undo")!.click();
 await vi.waitFor(()=>expect(deployView(p).querySelector(".deploy-note-body")?.textContent).toBe("Ships by hand"));
 expect(call).toHaveBeenCalledWith("deploy_note_save",{id:"note-edit",text:"Ships by hand\n",previous:"Ships through the release workflow\n"});
 expect(deployView(p).querySelector(".deploy-note-undo")).toBeNull();
});
it("clears a saved note, and Undo writes it again", async () => {
 const p = {...project,id:"note-clear"};
 let file: string | null = "Ships by hand\n";
 vi.mocked(call).mockImplementation(async (cmd: string, a?: unknown) => {
  const x = a as {text:string};
  if (cmd === "deploy_note_save") { file = x.text.trim() ? `${x.text.trim()}\n` : null; return null; }
  return file ? note(file) : {...note(""),instructions:null,needs_instructions:true};
 });
 deployView(p);
 await vi.waitFor(()=>expect(deployView(p).querySelector(".deploy-note-clear")).not.toBeNull());
 deployView(p).querySelector<HTMLButtonElement>(".deploy-note-clear")!.click();
 await vi.waitFor(()=>expect(deployView(p).querySelector(".deploy-note-body")).toBeNull());
 expect(call).toHaveBeenCalledWith("deploy_note_save",{id:"note-clear",text:"",previous:"Ships by hand\n"});
 expect(deployView(p).querySelector(".deploy-note-undone")?.textContent).toContain("cleared");
 deployView(p).querySelector<HTMLButtonElement>(".deploy-note-undo")!.click();
 await vi.waitFor(()=>expect(deployView(p).querySelector(".deploy-note-body")?.textContent).toBe("Ships by hand"));
 expect(call).toHaveBeenCalledWith("deploy_note_save",{id:"note-clear",text:"Ships by hand\n"});
});
it("says why an edit wasn't saved and keeps what was typed", async () => {
 const p = {...project,id:"note-moved"};
 vi.mocked(call).mockImplementation(async (cmd: string) => { if (cmd === "deploy_note_save") throw { message: "The deployment note changed since it was shown here, so it was left as it is. Refresh to see it." }; return note("Old\n"); });
 deployView(p);
 await vi.waitFor(()=>expect(deployView(p).querySelector(".deploy-note-edit")).not.toBeNull());
 deployView(p).querySelector<HTMLButtonElement>(".deploy-note-edit")!.click();
 const box = deployView(p).querySelector<HTMLTextAreaElement>(".deploy-note-text")!;
 box.value = "New"; box.dispatchEvent(new Event("input"));
 deployView(p).querySelector<HTMLButtonElement>(".deploy-note-save")!.click();
 await vi.waitFor(()=>expect(deployView(p).querySelector("[role=alert]")?.textContent).toContain("changed since"));
 expect(deployView(p).querySelector<HTMLTextAreaElement>(".deploy-note-text")!.value).toBe("New");
 expect(deployView(p).querySelector(".deploy-note-undo")).toBeNull();
});
it("drops Undo once the note is no longer the one the person's change left", async () => {
 const p = {...project,id:"note-moved-on"};
 let file: string | null = "Ships by hand\n";
 vi.mocked(call).mockImplementation(async (cmd: string, a?: unknown) => {
  const x = a as {text:string};
  if (cmd === "deploy_note_save") { file = x.text.trim() ? `${x.text.trim()}\n` : null; return null; }
  return file ? note(file) : {...note(""),instructions:null,needs_instructions:true};
 });
 deployView(p);
 await vi.waitFor(()=>expect(deployView(p).querySelector(".deploy-note-clear")).not.toBeNull());
 deployView(p).querySelector<HTMLButtonElement>(".deploy-note-clear")!.click();
 await vi.waitFor(()=>expect(deployView(p).querySelector(".deploy-note-undo")).not.toBeNull());
 // The Concierge writes a note afterwards: Undo would replace it, so it goes.
 file = "Ships through the release workflow\n";
 deployView(p).querySelector<HTMLButtonElement>(".deploy-refresh")!.click();
 await vi.waitFor(()=>expect(deployView(p).querySelector(".deploy-note-body")?.textContent).toBe("Ships through the release workflow"));
 expect(deployView(p).querySelector(".deploy-note-undo")).toBeNull();
 expect(deployView(p).textContent).not.toContain("Deployment note saved.");
});
it("says why Undo of a clear didn't go through", async () => {
 const p = {...project,id:"note-undo-fails"};
 let file: string | null = "Ships by hand\n";
 vi.mocked(call).mockImplementation(async (cmd: string, a?: unknown) => {
  if (cmd === "deploy_note_save") {
   if (file === null) throw { message: "Couldn't write .yoke/deploy.md in the project folder." };
   file = (a as {text:string}).text ? file : null; return null;
  }
  return file ? note(file) : {...note(""),instructions:null,needs_instructions:true};
 });
 deployView(p);
 await vi.waitFor(()=>expect(deployView(p).querySelector(".deploy-note-clear")).not.toBeNull());
 deployView(p).querySelector<HTMLButtonElement>(".deploy-note-clear")!.click();
 await vi.waitFor(()=>expect(deployView(p).querySelector(".deploy-note-undo")).not.toBeNull());
 deployView(p).querySelector<HTMLButtonElement>(".deploy-note-undo")!.click();
 await vi.waitFor(()=>expect(deployView(p).querySelector(".deploy-note-undone")?.parentElement?.querySelector("[role=alert]")?.textContent).toContain("Couldn't write"));
});

it("says no shipping method was identified only when GitHub was read", () => {
 const said = (over: object) => discoveryView(project,{loading:false,sending:false,sent:false,value:{repository:"hooli/search",methods:[],instructions:null,warnings:[],needs_instructions:true,...over}},vi.fn()).textContent!.includes("No shipping method was identified");
 expect(said({})).toBe(true);
 expect(said({repository:null})).toBe(false);
 // A read that failed is named in its warning, and may have held one.
 expect(said({warnings:["GitHub releases could not be read."]})).toBe(false);
});
it("reads nothing while the project's swarm is being prepared, then inspects on the next draw", async () => {
 const p = {...project,id:"preparing"};
 vi.mocked(call).mockResolvedValue({repository:"hooli/search",methods:[],instructions:null,warnings:[],needs_instructions:false});
 vi.mocked(swarmPreparing).mockReturnValueOnce(true);
 expect(deployView(p).textContent).toBe("Getting this project's swarm ready…");
 await new Promise(r => setTimeout(r, 0));
 expect(call).not.toHaveBeenCalled();
 expect(sitePreview).not.toHaveBeenCalled();
 deployView(p);
 await vi.waitFor(()=>expect(deployView(p).textContent).toContain("No shipping method was identified"));
});

it("keeps the drawn note only while focus is in it and its words are the same", () => {
 const note = (instructions: string) => discoveryView({ ...project, id: "kept-note" }, { loading: false, sending: false, sent: false, value: { repository: null, methods: [], instructions, warnings: [], needs_instructions: false } }, vi.fn()).querySelector(".deploy-note-body")!;
 const first = note("Run [the steps](https://example.com/one).");
 document.body.append(first);
 expect(note("Run [the steps](https://example.com/one).")).not.toBe(first);
 const second = note("Run [the steps](https://example.com/one).");
 document.body.replaceChildren(second);
 second.querySelector("a")!.focus();
 expect(note("Run [the steps](https://example.com/one).")).toBe(second);
 const changed = note("Run [the steps](https://example.com/two).");
 expect(changed).not.toBe(second);
 document.body.replaceChildren();
 expect(changed.querySelector<HTMLElement>("a")!.dataset.href).toBe("https://example.com/two");
});
