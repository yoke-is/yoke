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
 state.projects=projects;state.selected="p";state.notice=null;state.swarmFailures.clear();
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

it("keeps successful projects ready while a failed project is retried", async()=>{
 const good={...projects[0],id:"good"}, bad={...projects[0],id:"bad",folder:""};
 const rows=[good,bad], report={projects:rows,ready:[good],failed:[bad.id],blocked:[bad.id],message:"Choose Bad's folder"};
 let count=0,finish!: (value:unknown)=>void;
 invoke.mockImplementation(async(cmd:string)=>cmd==="list_projects"?rows:cmd==="ensure_project_swarms"?(++count===2?new Promise(resolve=>{finish=resolve;}):report):{});
 state.role="host";state.selected="good";await loadProjects();
 expect(state.swarmFailures.has("good")).toBe(false);expect(state.swarmFailures.has("bad")).toBe(true);
 const retry=loadProjects();await vi.waitFor(()=>expect(state.preparingSwarms).toBe(true));
 try {
  await expect((await import("./app")).call("chat_send",{id:"good"})).resolves.toEqual({});
  await expect((await import("./app")).call("chat_send",{id:"bad"})).rejects.toMatchObject({kind:"swarm_unresolved"});
 } finally {finish(report);}
 await retry;expect(count).toBe(2);
 await expect((await import("./app")).call("chat_send",{id:"bad"})).rejects.toMatchObject({kind:"swarm_unresolved"});
});
it("does not block non-project ids, Stop, history or closing access during setup",async()=>{
 state.role="host";state.projects=[{...projects[0],id:"unready"}];state.preparingSwarms=true;
 try {
  const {call}=await import("./app");
  await expect(call("bead_show",{id:"bead-1"})).resolves.toBeDefined();
  await expect(call("stop_all",{id:"unready"})).resolves.toBeDefined();
  await expect(call("chat_history",{id:"unready"})).resolves.toBeDefined();
  await expect(call("room_act",{id:"unready",act:"close"})).resolves.toBeDefined();
 } finally {state.preparingSwarms=false;}
});

it("lets a project on a Mac that answered work while another Mac is still being checked",async()=>{
 const here={...projects[0],id:"here"}, far={...projects[0],id:"far",kitchen:{host:"imac",name:"far"}};
 const rows=[here,far];
 let finish!: (value:unknown)=>void;
 invoke.mockImplementation(async(cmd:string,a?:{host?:string})=>cmd==="list_projects"?rows:cmd==="ensure_project_swarms"?(a?.host==="imac"?new Promise(resolve=>{finish=resolve;}):{projects:rows,ready:[here],failed:[],blocked:[],message:null}):{agents:[]});
 state.role="host";state.selected="here";
 const loading=loadProjects();
 const {call}=await import("./app");
 try {
  await vi.waitFor(()=>expect(state.preparingSwarms).toBe(true));
  await vi.waitFor(()=>expect(call("chat_send",{id:"here"})).resolves.toEqual({agents:[]}));
  await expect(call("chat_send",{id:"far"})).rejects.toMatchObject({kind:"preparing"});
  expect(invoke.mock.calls.some(([cmd,a])=>cmd==="kitchen_status"&&a?.id==="here")).toBe(true);
 } finally {finish({projects:rows,ready:[far],failed:[],blocked:[],message:null});}
 await loading;
 await expect(call("chat_send",{id:"far"})).resolves.toEqual({agents:[]});
});
