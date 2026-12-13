// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("./chat", () => ({ loadThreads: vi.fn(), ensureBeadIds: vi.fn() }));
vi.mock("./components/team", () => ({ noteLatest: vi.fn() }));
vi.stubGlobal("localStorage", {getItem:()=>null,setItem:()=>{}});
const {state,loadProjects,refreshProject}=await import("./app");
const projects=[{id:"p",name:"P",folder:"/p",kitchen:{host:"local",name:"p"}}];
beforeEach(()=>{
 invoke.mockReset(); invoke.mockImplementation(async(cmd:string)=>cmd==="list_projects"||cmd==="ensure_project_swarms"?projects:cmd==="has_beads"?true:{agents:[]});
 state.projects=projects;state.selected="p";state.notice=null;
});
it("provisions once while loading host projects, never during refresh",async()=>{
 state.role="host";await loadProjects();await refreshProject("p");
 expect(invoke.mock.calls.filter(([cmd])=>cmd==="ensure_project_swarms")).toHaveLength(1);
});
it("a guest never provisions swarms or gets a host-command notice",async()=>{
 state.role="guest";await loadProjects();await refreshProject("p");
 expect(invoke.mock.calls.some(([cmd])=>cmd==="ensure_project_swarms")).toBe(false);
 expect(state.notice).toBeNull();
});

it("shows projects while their first swarm setup is pending and blocks premature routing",async()=>{
 const pendingProjects=[{...projects[0],id:"pending",name:"Pending"}];
 let finish!: (value: unknown)=>void;
 invoke.mockImplementation(async(cmd:string)=>cmd==="ensure_project_swarms"?new Promise(resolve=>{finish=resolve;}):cmd==="list_projects"?pendingProjects:{});
 state.role="host";state.selected="pending";
 const loading=loadProjects();
 await vi.waitFor(()=>expect(state.preparingSwarms).toBe(true));
 expect(state.projects[0].name).toBe("Pending"); expect(state.loaded).toBe(true);
 try { await expect((await import("./app")).call("chat_send",{id:"pending"})).rejects.toMatchObject({kind:"preparing"}); }
 finally {finish(pendingProjects);}
 await loading; expect(state.preparingSwarms).toBe(false);
});
