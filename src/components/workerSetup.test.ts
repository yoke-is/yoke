// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
const app = vi.hoisted(() => ({call:vi.fn()}));
vi.mock("../app",()=>app);
beforeEach(()=>{vi.resetModules(); app.call.mockReset();document.body.replaceChildren();});
const flush=async()=>{for(let i=0;i<4;i++)await new Promise(r=>setTimeout(r,0));};
async function form(){const {workerSetup}=await import('./workerSetup');const view=workerSetup();document.body.append(view);const inputs=view.querySelectorAll('input');['fake-worker.local','/Users/fake/project','Worker'].forEach((v,i)=>inputs[i].value=v);return view;}
const click=(view:HTMLElement,text:string)=>[...view.querySelectorAll('button')].find(b=>b.textContent===text)!.click();
it('checks, installs, signs in and starts through the worker commands, without terminal instructions',async()=>{
 const view=await form();
 app.call.mockResolvedValueOnce({phase:'missing',free_gb:42,tools:[{id:'Codex',ready:false}],detail:'Missing tools'});
 click(view,'Check this Mac');await flush();expect(view.textContent).toContain('42.0 GB');
 app.call.mockResolvedValueOnce({phase:'signin',free_gb:40,tools:[{id:'Codex',ready:true}],detail:'Sign in'});click(view,'Set up this Mac');await flush();
 app.call.mockResolvedValueOnce({phase:'signin',free_gb:40,tools:[],detail:'Sign in',code:'FAKE-CODE',url:'https://auth.openai.com/codex/device'});click(view,'Sign in to Codex');await flush();expect(view.textContent).toContain('FAKE-CODE');
 app.call.mockResolvedValueOnce({phase:'ready',free_gb:40,tools:[],detail:'Ready'});app.call.mockResolvedValueOnce({phase:'running',free_gb:40,tools:[],detail:'Workers running'});click(view,'Check sign-in');await flush();expect(view.textContent).toContain('Workers running');
 expect(app.call.mock.calls.map(c=>c[1].action)).toEqual(['check','install','login','status','start']);
});
it("shows the worker's own refusal instead of blaming the connection",async()=>{
 const view=await form();app.call.mockResolvedValueOnce({phase:'ready',free_gb:40,tools:[{id:'Codex',ready:true}],detail:'Ready'});click(view,'Check this Mac');await flush();
 app.call.mockRejectedValueOnce({kind:'refused',message:'This folder has a stopped swarm. Resume it before connecting a worker.'});
 app.call.mockResolvedValueOnce({phase:'ready',free_gb:40,tools:[],detail:'Ready'});
 click(view,'Start worker agents');await flush();
 expect(view.textContent).toContain('This folder has a stopped swarm. Resume it before connecting a worker.');
 expect(view.textContent).not.toContain('Check the connection');
});
it('keeps raw tool errors off the screen',async()=>{
 const view=await form();app.call.mockRejectedValueOnce({kind:'failed',message:'command failed: ssh: raw stderr'});click(view,'Check this Mac');await flush();
 expect(view.textContent).toContain('Check the connection and try again');expect(view.textContent).not.toContain('raw stderr');
});
it('does not contact local or option-like SSH targets',async()=>{
 const view=await form();view.querySelector('input')!.value='-oProxyCommand=bad';click(view,'Check this Mac');await flush();expect(app.call).not.toHaveBeenCalled();expect(view.textContent).toContain("other Mac's SSH address");
});
it('keeps cancellation visible when an earlier request finishes late',async()=>{
 const view=await form();let finish!:(v:unknown)=>void;app.call.mockReturnValueOnce(new Promise(r=>finish=r));click(view,'Check this Mac');
 app.call.mockResolvedValueOnce({phase:'blocked',free_gb:0,tools:[],detail:'Cancelled'});click(view,'Cancel setup');await flush();
 finish({phase:'ready',free_gb:40,tools:[],detail:'Ready'});await flush();expect(view.textContent).toContain('Cancelled');expect(view.textContent).not.toContain('Start worker agents');
});
it('offers disconnect after a partial start and never invents disk facts on disconnect',async()=>{
 const view=await form();app.call.mockResolvedValueOnce({phase:'ready',free_gb:40,tools:[{id:'Codex',ready:true}],detail:'Ready'});click(view,'Check this Mac');await flush();
 app.call.mockRejectedValueOnce(new Error('start confirmation failed'));
 app.call.mockResolvedValueOnce({phase:'ready',free_gb:40,tools:[],detail:'Check worker',project:'owned-project'});
 click(view,'Start worker agents');await flush();expect(view.textContent).toContain('Disconnect worker');
 app.call.mockResolvedValueOnce({phase:'blocked',free_gb:0,tools:[],detail:'Disconnected'});click(view,'Disconnect worker');await flush();
 expect(view.textContent).toContain('Disconnected');expect(view.textContent).not.toContain('0.0 GB');
});
it('does not start polling after a rejected sign-in request',async()=>{
 const view=await form();app.call.mockResolvedValueOnce({phase:'signin',free_gb:40,tools:[],detail:'Sign in'});click(view,'Check this Mac');await flush();
 const timer=vi.spyOn(globalThis,'setTimeout');
 app.call.mockRejectedValueOnce(new Error('sign-in failed'));click(view,'Sign in to Codex');await flush();
 expect(timer.mock.calls.some(([,ms])=>ms===2000)).toBe(false);timer.mockRestore();
});
it('shows supervisor and worker sign-ins in one stage and sends only the pasted one-use code',async()=>{
 const view=await form();
 const claude={phase:'signin',free_gb:40,tools:[],detail:'Sign in to supervisor',provider:'claude'};
 app.call.mockResolvedValueOnce(claude);click(view,'Check this Mac');await flush();
 expect(view.textContent).toContain('Sign in to Claude');
 app.call.mockResolvedValueOnce({...claude,url:'https://claude.ai/oauth/authorize?fake=1'});
 click(view,'Sign in to Claude');await flush();
 const input=view.querySelector<HTMLInputElement>('input[aria-label="Claude sign-in code"]')!;
 expect(input).not.toBeNull();input.value='fake-once#state';
 app.call.mockResolvedValueOnce({phase:'signin',free_gb:40,tools:[],detail:'Sign in to worker',provider:'codex'});
 click(view,'Complete Claude sign-in');await flush();
 expect(app.call.mock.calls.at(-1)?.[1]).toEqual({target:{host:'fake-worker.local',folder:'/Users/fake/project',name:'Worker',signin_code:'fake-once#state'},action:'login_code'});
 expect(view.textContent).toContain('Sign in to Codex');
 expect(view.textContent).not.toContain('fake-once#state');
});
it('polls after submitting a Claude code while the remote token exchange is still pending',async()=>{
 const view=await form();
 const claude={phase:'signin',provider:'claude',free_gb:40,tools:[],detail:'Sign in',url:'https://claude.ai/oauth/authorize?fake=1'};
 app.call.mockResolvedValueOnce(claude);click(view,'Check this Mac');await flush();
 view.querySelector<HTMLInputElement>('input[aria-label="Claude sign-in code"]')!.value='fake-once#state';
 const timer=vi.spyOn(globalThis,'setTimeout');
 try {
  app.call.mockResolvedValueOnce(claude);click(view,'Complete Claude sign-in');await flush();
  const index=timer.mock.calls.findIndex(([,ms])=>ms===2000);
  expect(index).toBeGreaterThanOrEqual(0);
  clearTimeout(timer.mock.results[index].value);
  app.call.mockResolvedValueOnce({phase:'signin',provider:'codex',free_gb:40,tools:[],detail:'Sign in to Codex'});
  (timer.mock.calls[index][0] as ()=>void)();await flush();
  expect(view.textContent).toContain('Sign in to Codex');
 } finally {timer.mock.calls.forEach(([,ms],i)=>{if(ms===2000)clearTimeout(timer.mock.results[i].value);});timer.mockRestore();}
});
it('shows recovery actions when supervisor cleanup needs attention',async()=>{
 const view=await form();
 app.call.mockResolvedValueOnce({phase:'blocked',cleanup_pending:true,free_gb:0,tools:[],detail:'The supervisor may still be running. Retry setup or disconnect to confirm it stopped.'});
 click(view,'Check this Mac');await flush();
 expect([...view.querySelectorAll('button')].some(b=>b.textContent==='Retry setup')).toBe(true);
 expect(view.textContent).toContain('Disconnect worker');
 expect(view.textContent).not.toContain('0.0 GB');
 app.call.mockResolvedValueOnce({phase:'running',free_gb:40,tools:[],detail:'Worker running'});
 click(view,'Retry setup');await flush();
 expect(app.call.mock.calls.at(-1)?.[1].action).toBe('start');
 expect(view.textContent).toContain('Worker running');
});
describe('Claude sign-in code draft',()=>{
 const claude={phase:'signin',provider:'claude',free_gb:40,tools:[],detail:'Sign in',url:'https://claude.ai/oauth/authorize?fake=1'};
 const codeInput=(view:HTMLElement)=>view.querySelector<HTMLInputElement>('input[aria-label="Claude sign-in code"]')!;
 async function signin(){const view=await form();app.call.mockResolvedValueOnce(claude);click(view,'Check this Mac');await flush();return view;}
 it('keeps a half-typed code, its element and focus through a delayed status redraw',async()=>{
  const view=await signin();const input=codeInput(view);input.focus();input.value='half-ty';
  let finish!:(v:unknown)=>void;app.call.mockReturnValueOnce(new Promise(r=>finish=r));click(view,'Check sign-in');await flush();
  expect(codeInput(view)).toBe(input);expect(input.value).toBe('half-ty');
  input.focus();finish(claude);await flush();
  expect(codeInput(view)).toBe(input);expect(input.value).toBe('half-ty');expect(document.activeElement).toBe(input);
 });
 it('keeps the code after a failed submission so it can be retried',async()=>{
  const view=await signin();codeInput(view).value='fake-once#state';
  let fail!:(e:unknown)=>void;app.call.mockReturnValueOnce(new Promise((_,r)=>fail=r));click(view,'Complete Claude sign-in');await flush();
  fail(new Error('exchange failed'));await flush();
  expect(codeInput(view).value).toBe('fake-once#state');expect(view.textContent).toContain("didn't finish");
 });
 it('asks for the code instead of calling the Mac when the field is empty',async()=>{
  const view=await signin();const calls=app.call.mock.calls.length;codeInput(view).value='   ';
  click(view,'Complete Claude sign-in');await flush();
  expect(app.call.mock.calls.length).toBe(calls);expect(view.textContent).toContain('Paste the code from the Claude sign-in page');
 });
 it('clears the code once it is accepted, even when the answer is slow',async()=>{
  const view=await signin();const input=codeInput(view);input.value='fake-once#state';
  let finish!:(v:unknown)=>void;app.call.mockReturnValueOnce(new Promise(r=>finish=r));click(view,'Complete Claude sign-in');await flush();
  expect(input.value).toBe('fake-once#state');
  finish({...claude,detail:'Exchanging the code'});await flush();
  expect(codeInput(view)).toBe(input);expect(input.value).toBe('');
 });
 it('keeps a code corrected while the earlier one is being exchanged',async()=>{
  const view=await signin();const input=codeInput(view);input.value='typo-code';
  let finish!:(v:unknown)=>void;app.call.mockReturnValueOnce(new Promise(r=>finish=r));click(view,'Complete Claude sign-in');await flush();
  input.value='fixed-code';finish({...claude,detail:'Exchanging the code'});await flush();
  expect(input.value).toBe('fixed-code');
 });
 it('drops the code whenever the Claude step goes away',async()=>{
  const view=await signin();const input=codeInput(view);input.value='stale';
  app.call.mockResolvedValueOnce({phase:'signin',provider:'codex',free_gb:40,tools:[],detail:'Sign in to Codex'});click(view,'Check sign-in');await flush();
  expect(input.value).toBe('');
  app.call.mockResolvedValueOnce(claude);click(view,'Check again');await flush();codeInput(view).value='signed-in-elsewhere';
  app.call.mockResolvedValueOnce({phase:'ready',provider:'claude',free_gb:40,tools:[],detail:'Ready'});
  app.call.mockReturnValueOnce(new Promise(()=>{}));click(view,'Check sign-in');await flush();
  expect(input.value).toBe('');
 });
 it('clears the code on cancel and ignores the late answer it cancelled',async()=>{
  const view=await signin();const input=codeInput(view);input.value='again';
  let finish!:(v:unknown)=>void;app.call.mockReturnValueOnce(new Promise(r=>finish=r));click(view,'Check sign-in');await flush();
  app.call.mockResolvedValueOnce({phase:'blocked',free_gb:0,tools:[],detail:'Cancelled'});click(view,'Cancel setup');await flush();
  expect(input.value).toBe('');
  finish(claude);await flush();
  expect(view.textContent).toContain('Cancelled');expect(codeInput(view)).toBeNull();expect(input.value).toBe('');
 });
 it('clears the code on cancel even when the cancel request fails',async()=>{
  const view=await signin();const input=codeInput(view);input.value='half';
  app.call.mockReturnValueOnce(new Promise(()=>{}));click(view,'Check sign-in');await flush();
  app.call.mockRejectedValueOnce(new Error('cancel failed'));click(view,'Cancel setup');await flush();
  expect(codeInput(view)).toBe(input);expect(input.value).toBe('');
 });
});
