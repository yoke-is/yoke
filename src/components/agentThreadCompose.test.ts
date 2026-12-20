// @vitest-environment happy-dom
import {beforeEach,afterEach,expect,it,vi} from "vitest";
import type {GuestView} from "../app";
const p={id:"p",name:"Yoke",folder:"/y",kitchen:{host:"local",name:"yoke"}};
const app={call:vi.fn(async(..._args:unknown[])=>null as unknown),render:vi.fn(),refreshProject:vi.fn(),setView:vi.fn(),selectedProject:()=>p,state:{role:"host",projects:[p],selected:"p",view:"chat",joined:null as GuestView|null,mode:{kind:"view"},status:new Map(),beads:new Map(),rooms:new Map()}};
vi.mock("../app",()=>app);
vi.mock("../signin",()=>({signedInPerson:()=>null}));
vi.mock("./team",()=>({teamLine:()=>null}));
const event={type:"agent_chat" as const,id:"line",at:Date.now(),from:{name:"AD",project:"p"},to:{name:"AP",project:"p"},text:"Check delivery"};
const guest={name:"Sam",member:"guest",room:"p",connected:true,host_online:true,admitted:true,removed:false,problem:null,omitted_beads:0,outbox:[]} as GuestView;
beforeEach(()=>{vi.resetModules();vi.clearAllMocks();app.state.role="host";app.state.joined=null;document.body.replaceChildren();const saved=new Map<string,string>();vi.stubGlobal("localStorage",{getItem:(key:string)=>saved.get(key)??null,setItem:(key:string,value:string)=>saved.set(key,value),removeItem:(key:string)=>saved.delete(key),clear:()=>saved.clear()})});
afterEach(()=>{vi.unstubAllGlobals()});
async function open(){
  const {chat}=await import("../chat");
  const log=await import("./agentChatLogPanel");
  log.openAgentChatLog("p");
  chat.threads.set("p",[event]);
  const draw=()=>{document.body.replaceChildren(log.agentChatLogPanel(p as never)!)};app.render.mockImplementation(draw);draw();
  return document.querySelector<HTMLElement>(".agent-thread-compose")!;
}
const box=()=>document.querySelector<HTMLTextAreaElement>(".agent-thread-box")!;
const posts=()=>app.call.mock.calls.filter(([cmd])=>cmd==="agent_thread_post");

it("lets the host post into the agents' thread",async()=>{
  const compose=await open();
  expect(compose.hidden).toBe(false);
  app.call.mockImplementation(async(cmd)=>cmd==="agent_thread_post"?{events:[],errors:[],cursor:1,full:false}:null);
  box().value="@AP what next?";
  box().dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));
  await vi.waitFor(()=>expect(posts()).toHaveLength(1));
  expect(posts()[0][1]).toMatchObject({id:"p",text:"@AP what next?"});
  await vi.waitFor(()=>expect(box().value).toBe(""));
});

it("keeps a refused post in the box and says why",async()=>{
  await open();
  app.call.mockImplementation(async(cmd)=>{if(cmd==="agent_thread_post")throw {kind:"invalid",message:"say something after @agent"};return null;});
  box().value="@AP";
  document.querySelector<HTMLButtonElement>(".agent-thread-send")!.click();
  await vi.waitFor(()=>expect(document.querySelector(".agent-thread-error")!.textContent).toBe("Write something after the names."));
  expect(box().value).toBe("@AP");
});

it("gives an invited person no box to post from",async()=>{
  app.state.role="guest";app.state.joined=guest;
  const compose=await open();
  expect(compose.hidden).toBe(true);
  expect(document.querySelector('.agent-thread-compose:not([hidden])')).toBeNull();
});
