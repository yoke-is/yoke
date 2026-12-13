// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
vi.mock("../app", () => ({ call: vi.fn(), render: vi.fn(), setView: vi.fn() }));
vi.mock("../chat", () => ({ sendMessage: vi.fn() }));
import { discoveryView, deployView } from "./deployView";
import { call, setView } from "../app";
import { sendMessage } from "../chat";
import type { Project } from "../logic";
const project = { id: "search", name: "Search" } as Project;
afterEach(() => vi.clearAllMocks());
it("keeps deployment candidates and errors separate from any live claim", () => {
 const view = discoveryView(project, { loading: false, sending: false, sent: false, error: "Offline", value: { repository: "hooli/search", methods: [{name:"Vercel",evidence:"Check run: Vercel preview",candidate:true}], instructions: "Run the internal release playbook.", warnings:["Checks unavailable"], needs_instructions:false } }, vi.fn());
 expect(view.textContent).toContain("Candidate");
 expect(view.textContent).toContain("previous inspection");
 expect(view.textContent).toContain("Checks unavailable");
 expect(view.querySelector("pre")?.textContent).toBe("Run the internal release playbook.");
 expect(view.textContent).toContain("does not prove");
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
