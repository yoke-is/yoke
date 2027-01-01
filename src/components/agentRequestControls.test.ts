// @vitest-environment happy-dom
import {beforeEach,afterEach,expect,it,vi} from "vitest";
import type {GuestView} from "../app";
import type {AgentRequestState} from "../agentRequestLogic";
const p={id:"p",name:"Yoke",folder:"/y",kitchen:{host:"local",name:"yoke"}};
const app={call:vi.fn(async(..._args:unknown[])=>null as unknown),render:vi.fn(),refreshProject:vi.fn(),setView:vi.fn(),selectedProject:()=>p,state:{role:"host",projects:[p],selected:"p",view:"chat",joined:[] as GuestView[],mode:{kind:"view"},status:new Map(),beads:new Map(),rooms:new Map()}};
vi.mock("../app",()=>app);
vi.mock("../signin",()=>({signedInPerson:()=>null}));
vi.mock("./team",()=>({teamLine:()=>null}));
const event={type:"agent_chat" as const,id:"request",at:Date.now(),from:{name:"AD",project:"p"},to:{name:"AP",project:"remote"},text:"Check delivery",file:"request.md",request_hash:"hash"};
const request=(state:AgentRequestState["state"]="uncertain",extra:Partial<AgentRequestState>={}):AgentRequestState=>({id:"request",state,can_cancel:true,can_resend:state==="uncertain",can_poll:true,resend_id:null,...extra});
beforeEach(()=>{vi.resetModules();vi.clearAllMocks();app.render.mockReset();app.state.role="host";app.state.joined=[];document.body.replaceChildren();const saved=new Map<string,string>();vi.stubGlobal("localStorage",{getItem:(key:string)=>saved.get(key)??null,setItem:(key:string,value:string)=>saved.set(key,value),removeItem:(key:string)=>saved.delete(key),clear:()=>saved.clear()})});
afterEach(()=>{vi.clearAllTimers();vi.useRealTimers();vi.unstubAllGlobals()});
async function setup(status:AgentRequestState|null=request()){
  const {chat}=await import("../chat");
  const log=await import("./agentChatLogPanel");
  log.openAgentChatLog("p");
  chat.threads.set("p",[event]);chat.agentRequests.set("p",status?[status]:[]);
  const draw=()=>{document.body.replaceChildren(log.agentChatLogPanel(p as never)!)};app.render.mockImplementation(draw);draw();
  const row=document.querySelector<HTMLDetailsElement>('details.agent-chat')!;row.open=true;row.dispatchEvent(new Event("toggle"));
  return {chat,draw,row};
}
const actionCalls=()=>app.call.mock.calls.filter(([cmd])=>cmd==='chat_agent_action');
const control=(name:string)=>document.querySelector<HTMLButtonElement>(`[data-agent-control="${name}"]`)!;

it("keeps activity-only and guest rows free of lifecycle controls",async()=>{
  await setup(null);expect(document.querySelector('.agent-request-controls')).toBeNull();
  app.state.role="guest";app.state.joined=[{name:"Sam",member:"guest",room:"p",connected:true,host_online:true,admitted:true,removed:false,problem:null,omitted_beads:0,outbox:[]} as GuestView];const {chat,draw}=await setup();draw();expect(document.querySelector('.agent-request-controls')).toBeNull();
  const {agentRequestAction}=await import('../chat');await agentRequestAction(p as never,'request','cancel');expect(actionCalls()).toHaveLength(0);expect(chat.threads.get('p')).toHaveLength(1);
});

it("requires a separate acknowledged resend, preserving confirmation and focus across redraw",async()=>{
  const {draw}=await setup();control('resend').focus();control('resend').click();await Promise.resolve();
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('AP may already have the first request');
  expect(control('confirm').disabled).toBe(true);control('confirm').click();expect(actionCalls()).toHaveLength(0);
  const check=control('acknowledge') as unknown as HTMLInputElement;check.focus();check.click();await Promise.resolve();
  draw();await Promise.resolve();expect((control('acknowledge') as unknown as HTMLInputElement).checked).toBe(true);
  expect(document.activeElement?.getAttribute('data-agent-control')).toBe('acknowledge');
  expect(control('confirm').disabled).toBe(false);expect(actionCalls()).toHaveLength(0);
});

it("forgets an open confirmation once its row leaves the log, as the row forgets it was open",async()=>{
  const {chat,draw,row}=await setup();control('resend').click();control('acknowledge').click();
  draw();expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
  chat.threads.set('p',[]);draw();chat.threads.set('p',[event]);draw();
  const again=document.querySelector<HTMLDetailsElement>('details.agent-chat')!;expect(again).not.toBe(row);expect(again.open).toBe(false);
  again.open=true;again.dispatchEvent(new Event('toggle'));
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();expect(control('resend').disabled).toBe(false);expect(actionCalls()).toHaveLength(0);
});

it("sends once on repeated clicks and records the new request relationship",async()=>{
  const {chat}=await setup();let resolve!:(value:unknown)=>void;
  app.call.mockImplementation((cmd)=>cmd==='chat_agent_action'?new Promise(r=>{resolve=r}):Promise.resolve(null));
  control('resend').click();control('acknowledge').click();const confirm=control('confirm');confirm.click();confirm.click();
  expect(actionCalls()).toHaveLength(1);expect(app.call).toHaveBeenCalledWith('chat_agent_action',{id:'p',message:'request',action:'resend',confirm:true});
  resolve({events:[event,{...event,id:'fresh',at:event.at+1,resend_of:'request'}],errors:[],agent_requests:[request('uncertain',{can_resend:false,resend_id:'fresh'})]});
  await vi.waitFor(()=>expect(chat.agentRequests.get('p')?.[0].resend_id).toBe('fresh'));
  expect(document.body.textContent).toContain('Resent as a new request');expect(control('cancel').textContent).toBe('Cancel original request');expect(document.querySelector('[data-agent-control="resend"]')).toBeNull();
});

it("drops an open confirmation when a final reply arrives",async()=>{
  const {chat,draw}=await setup();control('resend').click();control('acknowledge').click();
  chat.agentRequests.set('p',[request('finished',{can_cancel:false,can_resend:false,can_poll:false})]);draw();
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();expect(document.querySelector('[data-agent-control="cancel"]')).toBeNull();expect(actionCalls()).toHaveLength(0);
});

it("uses cancellation wording without claiming the remote work is stopped",async()=>{
  await setup(request('open'));
  app.call.mockResolvedValue({events:[event,{type:'cancelled',id:'request',at:Date.now()}],errors:[],agent_requests:[request('cancel_unconfirmed',{can_cancel:false,can_resend:false,can_poll:false})]});
  control('cancel').click();await vi.waitFor(()=>expect(document.body.textContent).toContain('Cancellation unconfirmed'));
  expect(app.call).toHaveBeenCalledWith('chat_agent_action',{id:'p',message:'request',action:'cancel',confirm:false});expect(document.querySelector('[data-agent-control="cancel"]')).toBeNull();
});

it("polls agent-only outgoing requests so final replies update their controls",async()=>{
  const {chat}=await setup(request('open'));const {startPolling}=await import('../chat');
  app.call.mockResolvedValue({events:[event],errors:[],agent_requests:[request('finished',{can_cancel:false,can_resend:false,can_poll:false})]});
  vi.useFakeTimers();startPolling();await vi.advanceTimersByTimeAsync(4000);
  expect(app.call).toHaveBeenCalledWith('chat_poll',{id:'p'});expect(chat.agentRequests.get('p')?.[0].state).toBe('finished');expect(document.querySelector('[data-agent-control="cancel"]')).toBeNull();
});

it("shows definitive rejection copy after rechecking the request",async()=>{
  await setup();
  app.call.mockImplementation(cmd=>cmd==='chat_agent_action'?Promise.reject({kind:'invalid',message:'requests are paused by Stop'}):Promise.resolve({events:[event],errors:[],agent_requests:[request()]}));
  control('resend').click();control('acknowledge').click();control('confirm').click();
  await vi.waitFor(()=>expect(document.body.textContent).toContain('Requests are paused. Resume before resending.'));
});

it("says under Resend, once, that a failed resend's sender may not have been told",async()=>{
  await setup();
  const again={...event,id:'fresh',at:event.at+1,resend_of:'request'};
  app.call.mockImplementation(cmd=>cmd==='chat_agent_action'?Promise.reject({kind:'invalid',message:'the resend was not delivered and its sender could not be told'}):Promise.resolve({events:[event,again],errors:[],agent_requests:[request('uncertain',{can_resend:false,resend_id:'fresh'}),request('finished',{id:'fresh',can_cancel:false,can_resend:false})]}));
  control('resend').click();control('acknowledge').click();control('confirm').click();
  await vi.waitFor(()=>expect(document.querySelector('.agent-request-error')?.textContent).toBe('The resend wasn’t delivered, and Yoke couldn’t confirm that the agent that sent the request was told. Check with it yourself.'));
  expect(document.querySelectorAll('.agent-request-error')).toHaveLength(1);expect(document.body.textContent).toContain('Resent as a new request');expect(control('resend')).toBeNull();expect(actionCalls()).toHaveLength(1);
});

it("sends the thread's cursor with an action and adds only the lines after it",async()=>{
  const {chat}=await setup(request("open",{can_resend:false}));
  const cancelled={type:"cancelled" as const,id:"request",at:Date.now()};
  app.call.mockImplementationOnce(async()=>({events:[event],errors:[],cursor:100,full:true,agent_requests:[request("open",{can_resend:false})]}));
  const {agentRequestAction}=await import('../chat');
  await agentRequestAction(p as never,'request','cancel');
  expect(actionCalls()[0][1]).not.toHaveProperty('since');
  app.call.mockImplementationOnce(async()=>({events:[cancelled],errors:[],cursor:140,full:false,agent_requests:[request("cancel_requested",{can_cancel:false})]}));
  await agentRequestAction(p as never,'request','cancel');
  expect(actionCalls()[1][1]).toMatchObject({since:100});
  expect(chat.threads.get('p')?.map(e=>e.type)).toEqual(['agent_chat','cancelled']);
  expect(chat.agentRequests.get('p')?.[0].state).toBe('cancel_requested');
});
