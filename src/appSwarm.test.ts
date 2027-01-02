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
it("a rename that goes through takes back the last one's failure, and no other notice",async()=>{
 const {renameProject}=await import("./app");
 let full=true;
 invoke.mockImplementation(async(cmd:string)=>{
  if(cmd==="rename_project"&&full) throw {kind:"invalid",message:"The disk is full."};
  return cmd==="list_projects"||cmd==="ensure_project_swarms"?projects:{agents:[]};
 });
 state.role="host";
 await renameProject("p","Q","");expect(state.notice).toBe("The disk is full.");
 full=false;await renameProject("p","Q","");expect(state.notice).toBeNull();
 full=true;await renameProject("p","R","");state.notice="Removed “B” from Yoke.";
 full=false;await renameProject("p","R","");expect(state.notice).toBe("Removed “B” from Yoke.");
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
 try {
  const {call}=await import("./app");
  await expect(call("chat_send",{id:"pending"})).rejects.toMatchObject({kind:"preparing"});
  // Read from this Mac's files, so it needs no swarm.
  await expect(call("message_timing_read",{id:"pending"})).resolves.toEqual({});
 }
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

it("works in the project this Mac joined whatever its own swarms are doing, and never checks that one",async()=>{
 const mine={...projects[0],id:"mine",folder:""}, room={...projects[0],id:"room",folder:"",kitchen:{host:"the owner's Mac",name:"kitchen"}};
 const report={projects:[mine],ready:[],failed:["mine"],blocked:["mine"],message:"Choose P's folder"};
 let finish!: (value:unknown)=>void;
 invoke.mockImplementation(async(cmd:string)=>cmd==="list_projects"?[mine,room]:cmd==="ensure_project_swarms"?new Promise(resolve=>{finish=resolve;}):{agents:[]});
 Object.assign(state,{role:"host",selected:"room",joined:[{room:"room",member:"m",name:"Ana"}]});
 try {
  const {call}=await import("./app");
  const loading=loadProjects();
  // Its own is still being checked.
  await vi.waitFor(()=>expect(state.preparingSwarms).toBe(true));
  await vi.waitFor(()=>expect(finish).toBeDefined());
  await expect(call("chat_send",{id:"mine"})).rejects.toMatchObject({kind:"preparing"});
  await expect(call("chat_send",{id:"room"})).resolves.toEqual({agents:[]});
  await refreshProject("room");
  expect(state.status.get("room")).toEqual({agents:[]});
  finish(report);
  await loading;
  // Its own is broken, and the report, which lists only this Mac's own, doesn't drop the joined one.
  expect(state.projects.map(p=>p.id)).toEqual(["mine","room"]);
  await expect(call("chat_send",{id:"mine"})).rejects.toMatchObject({kind:"swarm_unresolved"});
  await expect(call("chat_send",{id:"room"})).resolves.toEqual({agents:[]});
  expect(invoke.mock.calls.filter(([cmd])=>cmd==="ensure_project_swarms").map(([,a])=>a)).toEqual([{host:"local"}]);
 } finally {state.joined=[];state.preparingSwarms=false;}
});

it("forgetMac leaves the person where they are, says the agents keep running, and resolves after the list drops it", async()=>{
 const mac={id:"mini",name:"Mac mini",folder:"/Users/me/Projects",kitchen:{host:"mini.local",name:"k"},remote_agent:true};
 let listed:unknown[]=[...projects,mac];
 invoke.mockImplementation(async(cmd:string)=>{ if(cmd==="remove_project"){listed=projects;return null;} return cmd==="list_projects"||cmd==="ensure_project_swarms"?listed:cmd==="has_beads"?true:{agents:[]}; });
 state.role="host";state.projects=listed as never;state.mode={kind:"settings"} as never;
 const {forgetMac}=await import("./app");
 expect(await forgetMac(mac as never)).toBe(true);
 expect(state.projects.map(p=>p.id)).toEqual(["p"]);
 expect(state.mode).toEqual({kind:"settings"});
 expect(state.notice).toBe("Forgot “Mac mini”. Its agents keep running on mini.local.");
});

it("forgetMac of the Mac on screen, or being renamed, moves the person off it", async()=>{
 const mac={id:"mini",name:"Mac mini",folder:"/x",kitchen:{host:"mini.local",name:"k"},remote_agent:true};
 let listed:unknown[]=[...projects,mac];
 invoke.mockImplementation(async(cmd:string)=>{ if(cmd==="remove_project"){listed=projects;return "Its preview is coming down.";} return cmd==="list_projects"||cmd==="ensure_project_swarms"?listed:cmd==="has_beads"?true:{agents:[]}; });
 state.role="host";state.projects=listed as never;state.selected="mini";state.mode={kind:"rename",id:"mini"} as never;
 const {forgetMac}=await import("./app");
 expect(await forgetMac(mac as never)).toBe(true);
 expect([state.selected,state.mode]).toEqual(["p",{kind:"view"}]);
 expect(state.notice).toBe("Forgot “Mac mini”. Its agents keep running on mini.local. Its preview is coming down.");
});

it("forgetMac says why it couldn't, and leaves the person and the list as they were", async()=>{
 const mac={id:"mini",name:"Mac mini",folder:"/x",kitchen:{host:"mini.local",name:"k"},remote_agent:true};
 const listed=[...projects,mac];
 state.role="host";state.projects=listed as never;state.mode={kind:"settings"} as never;
 const {forgetMac}=await import("./app");
 invoke.mockImplementation(async(cmd:string)=>{ if(cmd==="remove_project") throw {kind:"failed",message:"No such project."}; return listed; });
 expect(await forgetMac(mac as never)).toBe(false);
 expect([state.mode,state.projects.length,state.notice]).toEqual([{kind:"settings"},2,"No such project."]);
});

it("removeProject leaves the person on their page, unless it was about that project", async()=>{
 const {removeProject}=await import("./app");
 const gone={...projects[0],id:"gone",name:"Gone"};
 invoke.mockImplementation(async(cmd:string)=>cmd==="remove_project"?null:cmd==="has_beads"?true:cmd==="list_projects"||cmd==="ensure_project_swarms"?projects:{agents:[]});
 for (const [mode,after] of [[{kind:"inbox"},{kind:"inbox"}],[{kind:"rename",id:"gone"},{kind:"view"}]]) {
  state.role="host";state.projects=[projects[0],gone];state.mode=mode as never;
  await removeProject(gone as never);
  expect(state.mode).toEqual(after);
 }
 state.mode={kind:"view"};
});

it("draws a project once when it's selected, without waiting for any read of it",async()=>{
 const {select,onRender}=await import("./app");
 const {ensureBeadIds}=await import("./chat");
 vi.mocked(ensureBeadIds).mockClear();
 state.role="host";state.projects=[projects[0],{...projects[0],id:"next",name:"Next"}];state.selected="p";
 invoke.mockImplementation(()=>new Promise(()=>{}));
 const drawn: unknown[]=[];
 // Its task list counts as empty until read, so it is asked for after the draw: before it, answered asks look unfiled.
 onRender(()=>drawn.push([state.selected,state.status.get("next"),vi.mocked(ensureBeadIds).mock.calls.length]));
 try { select("next"); } finally { onRender(()=>{}); }
 expect(drawn).toEqual([["next","loading",0]]);
 expect(ensureBeadIds).toHaveBeenCalledWith("next");
 expect(invoke).toHaveBeenCalledWith("kitchen_status",{id:"next"});
});

it("tells a waiter each of this Mac's own projects once it can be read for good, and again after a time it couldn't",async()=>{
 vi.resetModules();
 const {state,loadProjects,onProjectReadable,projectReadable,call}=await import("./app");
 const p=(id:string,host="local")=>({...projects[0],id,folder:`/${id}`,kitchen:{host,name:id}});
 const fine=p("fine"), broken=p("broken"), away=p("away"), far=p("far-off","imac"), theirs=p("theirs","the owner's Mac");
 const rows=[fine,broken,away,far,theirs], own=[fine,broken,away,far];
 let blocked=["broken"], finish!: (value:unknown)=>void;
 invoke.mockImplementation(async(cmd:string,a?:{host?:string})=>{
  if(cmd==="list_projects") return rows;
  if(cmd!=="ensure_project_swarms") return {agents:[]};
  if(a?.host==="imac") return new Promise(resolve=>{finish=resolve;});
  // Its Mac is asleep: neither ready nor blocked.
  return {projects:own,ready:blocked.length?[fine]:[fine,broken],failed:["away",...blocked],blocked,message:null};
 });
 Object.assign(state,{role:"host",selected:"fine",joined:[{room:"theirs",member:"m",name:"Ana"}]});
 const told:string[]=[], reads:Promise<unknown>[]=[];
 onProjectReadable((id)=>{ told.push(id); reads.push(call("room_canvas_take",{id})); });
 // Before the list is read, when nothing yet refuses a read.
 expect(projectReadable("fine")).toBe(false);
 const farAnswers=()=>finish({projects:own,ready:[far],failed:[],blocked:[],message:null});
 let loading=loadProjects();
 await vi.waitFor(()=>expect(told).toEqual(["fine"]));
 await vi.waitFor(()=>expect(finish).toBeDefined());
 expect(own.map((x)=>projectReadable(x.id))).toEqual([true,false,false,false]);
 farAnswers(); await loading;
 expect(told).toEqual(["fine","far-off","away"]);
 expect(projectReadable("broken")).toBe(false);
 // Checked again: the one put right, and the one that couldn't be read meanwhile.
 blocked=[]; told.length=0;
 loading=loadProjects();
 await vi.waitFor(()=>expect(told).toEqual(["broken"]));
 farAnswers(); await loading;
 expect(told).toEqual(["broken","away"]);
 await expect(Promise.all(reads)).resolves.toHaveLength(5);
 const late:string[]=[];
 onProjectReadable((id)=>late.push(id));
 expect(late.sort()).toEqual(["away","broken","far-off","fine"]);
});

it("counts no project as readable after a launch while everything is stopped, until Resume has it checked",async()=>{
 vi.resetModules();
 const {state,loadProjects,onProjectReadable,projectReadable}=await import("./app");
 let stopped=true;
 invoke.mockImplementation(async(cmd:string)=>{
  if(cmd==="ensure_project_swarms"&&stopped) throw {kind:"stopped",message:"Everything is stopped."};
  return cmd==="list_projects"||cmd==="ensure_project_swarms"?projects:{agents:[]};
 });
 state.role="host";
 const told:string[]=[];
 onProjectReadable((id)=>told.push(id));
 await loadProjects();
 expect([state.preparingSwarms,projectReadable("p"),told]).toEqual([false,false,[]]);
 stopped=false;
 await loadProjects();
 expect([projectReadable("p"),told]).toEqual([true,["p"]]);
});

it("reads each project's chat once its own Mac is checked, and a joined project's at once",async()=>{
 vi.resetModules();
 const {state,loadProjects}=await import("./app"), {loadThreads}=await import("./chat");
 const p=(id:string,host="local")=>({...projects[0],id,folder:`/${id}`,kitchen:{host,name:id}});
 const here=p("here"), broken=p("broken"), far=p("far","imac"), own=[here,broken,far], rows=[...own,p("room","the owner's Mac")];
 const finish:Record<string,()=>void>={};
 invoke.mockImplementation(async(cmd:string,a?:{host:string})=>cmd==="list_projects"?rows:cmd!=="ensure_project_swarms"?{agents:[]}
  :new Promise(resolve=>{finish[a!.host]=()=>resolve({projects:own,ready:a!.host==="imac"?[far]:[here],failed:[],blocked:a!.host==="imac"?[]:["broken"],message:null});}));
 Object.assign(state,{role:"host",selected:"here",joined:[{room:"room",member:"m",name:"Ana"}]});
 vi.mocked(loadThreads).mockClear();
 const asked=()=>vi.mocked(loadThreads).mock.calls.map(([list,early])=>[list.map(x=>x.id).join(),!!early]);
 const loading=loadProjects();
 await vi.waitFor(()=>expect(Object.keys(finish)).toHaveLength(2));
 expect(asked()).toEqual([["room",true]]);
 finish.local!();
 await vi.waitFor(()=>expect(asked()).toEqual([["room",true],["here",true]]));
 finish.imac!(); await loading;
 expect(asked()).toEqual([["room",true],["here",true],["far",true],["here,broken,far,room",false]]);
});

it("tells of a project again after a check that failed outright, since what came during it was left alone",async()=>{
 vi.resetModules();
 const {state,loadProjects,onProjectReadable}=await import("./app");
 let fails=false;
 invoke.mockImplementation(async(cmd:string)=>{
  if(cmd==="list_projects") return projects;
  if(cmd!=="ensure_project_swarms") return {agents:[]};
  if(fails) throw {kind:"failed",message:"Kitchen didn't answer."};
  return {projects,ready:[],failed:["p"],blocked:[],message:null};
 });
 state.role="host";
 const told:string[]=[];
 onProjectReadable((id)=>told.push(id));
 await loadProjects();
 expect(told).toEqual(["p"]);
 fails=true;
 await loadProjects();
 expect(told).toEqual(["p","p"]);
});

it("hands the window Kitchen's error as plain words, with Kitchen's own apart",async()=>{
 const raw="command failed: kitchen ticket on local: ERR_KITCHEN supervisor unavailable: kitchen p is not open; run kitchen open --resume in /p";
 invoke.mockImplementation(async()=>{throw {kind:"failed",message:raw};});
 await expect((await import("./app")).call("rename_project",{id:"p"})).rejects.toEqual({kind:"failed",message:"This project's agents aren't running.",details:raw});
 expect(invoke).toHaveBeenCalledWith("log_ui",{line:`the window left out: failed: ${raw}`});
});

it("leaves a project without agents usable, and checks it again only once it has a swarm",async()=>{
 // A copy made after a reset isn't the one this file loaded, so all of it comes from one import.
 vi.resetModules();
 const {state,loadProjects,call}=await import("./app");
 const bare={...projects[0],id:"bare",kitchen:{host:"local",name:"no-swarm:bare"}}, led={...bare,kitchen:{host:"local",name:"p"}};
 let rows=[bare];
 invoke.mockImplementation(async(cmd:string)=>cmd==="list_projects"?rows:cmd==="ensure_project_swarms"?{projects:rows,ready:rows,failed:[],blocked:[],message:null}:cmd==="has_beads"?true:{kitchen_id:"",agents:[]});
 state.role="host";state.selected="bare";await loadProjects();
 expect(state.swarmFailures.has("bare")).toBe(false);expect(state.notice).toBeNull();
 await expect(call("chat_send",{id:"bare"})).resolves.toBeTruthy();
 const checks=()=>invoke.mock.calls.filter(([cmd])=>cmd==="ensure_project_swarms").length;
 const before=checks();await loadProjects();expect(checks()).toBe(before);
 rows=[led];await loadProjects();
 expect(checks()).toBe(before+1);expect(state.projects[0].kitchen.name).toBe("p");
});
