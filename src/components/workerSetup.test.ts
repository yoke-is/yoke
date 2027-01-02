// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
const app = vi.hoisted(() => ({call:vi.fn(), contact:vi.fn()}));
const ready = {step:'ready',address:'fake-worker.local',fingerprint:null,key_type:null,known_key:false,known_as:null,undo:[]};
// First contact answers apart from the setup steps, so each test's queue of setup answers holds.
vi.mock("../app",()=>({call:(cmd:string,args:unknown)=>/^worker_(contact|trust|authorize)/.test(cmd)?app.contact(cmd,args):app.call(cmd,args)}));
beforeEach(()=>{vi.resetModules(); app.call.mockReset(); app.contact.mockReset(); app.contact.mockResolvedValue(ready); document.body.replaceChildren();});
const flush=async()=>{for(let i=0;i<4;i++)await new Promise(r=>setTimeout(r,0));};
async function form(){const {workerSetup}=await import('./workerSetup');const view=workerSetup();document.body.append(view);const inputs=view.querySelectorAll('input');['fake-worker.local','/Users/fake/project','Worker'].forEach((v,i)=>inputs[i].value=v);return view;}
const click=(view:HTMLElement,text:string)=>[...view.querySelectorAll('button')].find(b=>b.textContent===text)!.click();
const buttons=(view:HTMLElement)=>[...view.querySelectorAll('button')].map(b=>b.textContent);
/** Watches the 2 s sign-in polls; `next()` runs the latest one now instead of waiting. */
function polls(){const timer=vi.spyOn(globalThis,'setTimeout');const pending=()=>timer.mock.calls.map(([f,ms],i)=>({f,ms,id:timer.mock.results[i].value})).filter(t=>t.ms===2000);
 return {count:()=>pending().length,async next(){const t=pending().at(-1)!;clearTimeout(t.id);(t.f as ()=>void)();await flush();},stop(){pending().forEach(t=>clearTimeout(t.id));timer.mockRestore();}};}
it('checks, installs, signs in and starts through the worker commands, without terminal instructions',async()=>{
 const view=await form();
 app.call.mockResolvedValueOnce({phase:'missing',free_gb:42,tools:[{id:'Codex',ready:false}],detail:'Missing tools'});
 click(view,'Check this Mac');await flush();expect(view.textContent).toContain('42.0 GB');
 app.call.mockResolvedValueOnce({phase:'signin',free_gb:40,tools:[{id:'Codex',ready:true}],detail:'Sign in'});click(view,'Set up this Mac');await flush();
 app.call.mockResolvedValueOnce({phase:'signin',free_gb:40,tools:[],detail:'Sign in',code:'FAKE-CODE',url:'https://auth.openai.com/codex/device'});app.call.mockResolvedValueOnce(undefined);
 const poll=polls();
 try {
  click(view,'Sign in to Codex for fake-worker.local');await flush();
  expect(app.call.mock.calls.at(-1)).toEqual(['open_url',{url:'https://auth.openai.com/codex/device'}]);
  expect(view.querySelector('.worker-signin h4')!.textContent).toBe('Sign in to Codex for fake-worker.local');
  expect(view.querySelector('.worker-code')!.textContent).toBe('FAKE-CODE');expect(view.textContent).toContain('type this code');
  expect(buttons(view)).not.toContain('Check sign-in');expect(buttons(view)).not.toContain('Check again');
  app.call.mockResolvedValueOnce({phase:'ready',free_gb:40,tools:[],detail:'Ready'});app.call.mockResolvedValueOnce({phase:'running',free_gb:40,tools:[],detail:'Workers running'});await poll.next();expect(view.textContent).toContain('Workers running');
 } finally {poll.stop();}
 expect(app.call.mock.calls.filter(c=>c[0]==='worker_setup').map(c=>c[1].action)).toEqual(['check','install','login','status','start']);
});
it('draws Clean old setup downloads, which deletes on its press, red',async()=>{
 const view=await form();app.call.mockResolvedValueOnce({phase:'blocked',free_gb:2,tools:[{id:'Codex',ready:false}],detail:'Low disk'});click(view,'Check this Mac');await flush();
 expect([...view.querySelectorAll('button')].find(b=>b.textContent==='Clean old setup downloads')!.classList.contains('danger')).toBe(true);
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
 const view=await form();let finish!:(v:unknown)=>void;app.call.mockReturnValueOnce(new Promise(r=>finish=r));click(view,'Check this Mac');await flush();
 app.call.mockResolvedValueOnce({phase:'blocked',free_gb:0,tools:[],detail:'Cancelled'});click(view,'Cancel setup');await flush();
 finish({phase:'ready',free_gb:40,tools:[],detail:'Ready'});await flush();expect(view.textContent).toContain('Cancelled');expect(view.textContent).not.toContain('Start worker agents');
});
describe('a Cancel pressed while Start runs',()=>{
 const later=()=>{let yes!:(v:unknown)=>void,no!:(e:unknown)=>void;const answer=new Promise((a,b)=>{yes=a;no=b;});return {answer,yes,no};};
 const check=(phase:string,detail:string,more={})=>({phase,free_gb:40,tools:[],detail,...more});
 const requested=check('blocked','Cancellation requested. Check this Mac to confirm setup stopped.');
 const stopped={kind:'refused',message:'Worker setup stopped.'};
 const running=check('running','Worker agent is running on your other Mac.',{project:'p1'});
 const actions=()=>app.call.mock.calls.map(c=>c[1].action);
 /** Start and Cancel both pressed, neither answered. */
 async function pressed(){
  const view=await form();app.call.mockResolvedValueOnce(check('ready','Ready'));click(view,'Check this Mac');await flush();
  const start=later(),cancel=later();
  app.call.mockReturnValueOnce(start.answer);click(view,'Start worker agents');await flush();
  app.call.mockReturnValueOnce(cancel.answer);click(view,'Cancel setup');await flush();
  return {view,start,cancel};
 }
 it.each(['start','cancel'])('says the worker runs, with Disconnect worker, when the %s answers first',async(first)=>{
  const {view,start,cancel}=await pressed();
  const answers=[()=>start.yes(running),()=>cancel.yes(requested)];if(first==='cancel')answers.reverse();
  for(const answer of answers){answer();await flush();}
  expect(view.textContent).toContain('Worker agent is running on your other Mac.');expect(view.textContent).not.toContain('Cancellation requested');
  expect(buttons(view)).toContain('Disconnect worker');expect(actions()).toEqual(['check','start','cancel']);
 });
 it.each(['start','cancel'])('says setup stopped when the %s answers first',async(first)=>{
  const {view,start,cancel}=await pressed();app.call.mockResolvedValueOnce(check('ready','Ready to start'));
  const answers=[()=>start.no(stopped),()=>cancel.yes(requested)];if(first==='cancel')answers.reverse();
  for(const answer of answers){answer();await flush();}
  expect(view.querySelector('.worker-error')!.textContent).toBe('Worker setup stopped.');
  expect(view.textContent).not.toContain('Cancellation requested');expect(buttons(view)).toContain('Start worker agents');
  expect(actions(),'nothing starts again by itself').toEqual(['check','start','cancel','status']);
 });
 it('gives the cleanup note, not that setup stopped, when the supervisor may still run',async()=>{
  const {view,start,cancel}=await pressed();cancel.yes(requested);await flush();
  app.call.mockResolvedValueOnce(check('blocked','The supervisor may still be running.',{cleanup_pending:true}));start.no(stopped);await flush();
  expect(view.textContent).toContain('The supervisor may still be running.');expect(view.textContent).not.toContain('Worker setup stopped.');
  expect(buttons(view)).toEqual(expect.arrayContaining(['Retry setup','Disconnect worker']));
 });
 it('shows how Start ended when the Cancel itself fails, or is pressed twice',async()=>{
  const {view,start,cancel}=await pressed();cancel.no(new Error('ssh dropped'));await flush();
  expect(view.textContent).toContain("This step didn't finish");
  app.call.mockResolvedValueOnce(requested);click(view,'Cancel setup');await flush();
  start.yes(running);await flush();
  expect(view.textContent).toContain('Worker agent is running');expect(view.querySelector('.worker-error')!.textContent).toBe('');
 });
 it('leaves a setup started meanwhile alone, on the same Mac or another',async()=>{
  const same=await pressed();same.cancel.yes(requested);await flush();
  app.call.mockResolvedValueOnce(check('missing','Tools are missing'));click(same.view,'Check again');await flush();
  same.start.yes(running);await flush();
  expect(same.view.textContent).toContain('Tools are missing');expect(same.view.textContent).not.toContain('Worker agent is running');
  vi.resetModules();document.body.replaceChildren();app.call.mockReset();
  const other=await pressed();other.cancel.yes(requested);await flush();
  click(other.view,'Choose another Mac');other.start.no(stopped);await flush();
  expect(other.view.textContent).not.toContain('Worker setup stopped.');expect(actions()).toEqual(['check','start','cancel']);
 });
 it("keeps Cancel's own answer once Start's failure has been shown",async()=>{
  const view=await form();app.call.mockResolvedValueOnce(check('ready','Ready'));click(view,'Check this Mac');await flush();
  app.call.mockRejectedValueOnce({kind:'refused',message:"The worker hasn't confirmed it is running."});app.call.mockResolvedValueOnce(check('ready','Ready'));
  click(view,'Start worker agents');await flush();expect(view.textContent).toContain("hasn't confirmed");
  app.call.mockResolvedValueOnce(requested);click(view,'Cancel setup');await flush();
  expect(view.textContent).toContain('Cancellation requested');expect(view.textContent).not.toContain("hasn't confirmed");
  expect(actions()).toEqual(['check','start','status','cancel']);
 });
 it("keeps one Mac's Start out of a Cancel on the next Mac",async()=>{
  const {view,start,cancel}=await pressed();cancel.yes(requested);await flush();click(view,'Choose another Mac');
  app.call.mockReturnValueOnce(new Promise(()=>{}));click(view,'Check this Mac');await flush();
  app.call.mockResolvedValueOnce(check('blocked','Canceled there'));click(view,'Cancel setup');await flush();
  start.yes(running);await flush();
  expect(view.textContent).toContain('Canceled there');expect(view.textContent).not.toContain('Worker agent is running');
 });
 it('drops the status read for an old Start once a new step is taken',async()=>{
  const {view,start,cancel}=await pressed();cancel.yes(requested);await flush();
  const status=later();app.call.mockReturnValueOnce(status.answer);start.no(stopped);await flush();
  app.call.mockResolvedValueOnce(check('missing','Tools are missing'));click(view,'Check again');await flush();
  status.yes(check('ready','Ready to start'));await flush();
  expect(view.textContent).toContain('Tools are missing');expect(view.textContent).not.toContain('Worker setup stopped.');
 });
});
it('offers disconnect after a partial start and never invents disk facts on disconnect',async()=>{
 const view=await form();app.call.mockResolvedValueOnce({phase:'ready',free_gb:40,tools:[{id:'Codex',ready:true}],detail:'Ready'});click(view,'Check this Mac');await flush();
 app.call.mockRejectedValueOnce(new Error('start confirmation failed'));
 app.call.mockResolvedValueOnce({phase:'ready',free_gb:40,tools:[],detail:'Check worker',project:'owned-project'});
 click(view,'Start worker agents');await flush();expect(view.textContent).toContain('Disconnect worker');
 expect([...view.querySelectorAll('button')].find(b=>b.textContent==='Disconnect worker')!.classList.contains('danger')).toBe(true);
 app.call.mockResolvedValueOnce({phase:'blocked',free_gb:0,tools:[],detail:'Disconnected'});click(view,'Disconnect worker');await flush();
 expect(view.textContent).toContain('Disconnected');expect(view.textContent).not.toContain('0.0 GB');
});
it('does not start polling after a rejected sign-in request',async()=>{
 const view=await form();app.call.mockResolvedValueOnce({phase:'signin',free_gb:40,tools:[],detail:'Sign in'});click(view,'Check this Mac');await flush();
 const timer=vi.spyOn(globalThis,'setTimeout');
 app.call.mockRejectedValueOnce(new Error('sign-in failed'));click(view,'Sign in to Codex for fake-worker.local');await flush();
 expect(timer.mock.calls.some(([,ms])=>ms===2000)).toBe(false);timer.mockRestore();
});
it('shows supervisor and worker sign-ins in one stage and sends only the pasted one-use code',async()=>{
 const view=await form();
 const claude={phase:'signin',free_gb:40,tools:[],detail:'Sign in to supervisor',provider:'claude'};
 app.call.mockResolvedValueOnce(claude);click(view,'Check this Mac');await flush();
 expect(view.textContent).toContain('Sign in to Claude');
 app.call.mockResolvedValueOnce({...claude,url:'https://claude.ai/oauth/authorize?fake=1'});
 app.call.mockResolvedValueOnce(undefined);click(view,'Sign in to Claude for fake-worker.local');await flush();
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
it('offers to repair setup history Yoke cannot read, from a check or a refused step',async()=>{
 const view=await form();
 const repair=()=>[...view.querySelectorAll('button')].find(b=>b.textContent==='Repair setup history');
 app.call.mockResolvedValueOnce({phase:'blocked',cleanup_pending:true,free_gb:0,tools:[],detail:"Worker cleanup history couldn't be read. Existing agents were kept."});
 click(view,'Check this Mac');await flush();
 expect(repair()).toBeDefined();
 app.call.mockResolvedValueOnce({phase:'blocked',cleanup_pending:true,free_gb:0,tools:[],detail:"Set aside setup history Yoke couldn't read (pending cleanups), keeping copies of the originals in Yoke's data folder. The supervisor may still be running."});
 repair()!.click();await flush();
 expect(app.call.mock.calls.at(-1)?.[1].action).toBe('repair_history');
 expect(view.textContent).toContain("Set aside setup history Yoke couldn't read");
 expect(repair()).toBeUndefined();
 app.call.mockRejectedValueOnce({kind:'refused',message:"Worker engine history couldn't be read."}).mockRejectedValueOnce(new Error('no status'));
 click(view,'Retry setup');await flush();
 expect(repair()).toBeDefined();
});
async function opened(macs:unknown){const {workerSetup,workerSetupShown}=await import('./workerSetup');app.call.mockImplementation(async(cmd:string)=>{if(cmd!=='nearby_macs')return undefined;if(macs instanceof Error)throw macs;return macs;});const view=workerSetup();document.body.append(view);workerSetupShown();await flush();return view;}
const address=(view:HTMLElement)=>view.querySelector<HTMLInputElement>('input[placeholder="you@worker-mac.local"]')!;
it('lists the Macs on this network by name and checks the one picked, named after it',async()=>{
 const view=await opened([{name:'Pool House iMac',host:'Pool-House-iMac.local'},{name:'Studio Mac mini',host:'Studio-Mac-mini.local'}]);
 expect([...view.querySelectorAll('.worker-mac span')].map(s=>s.textContent)).toEqual(['Pool House iMac','Studio Mac mini']);
 expect(address(view).closest('label')!.hidden).toBe(true);
 view.querySelectorAll<HTMLInputElement>('.worker-mac input')[1].click();
 view.querySelectorAll('input')[3].value='/Users/fake/project';
 app.call.mockResolvedValueOnce({phase:'missing',free_gb:42,tools:[],detail:'Missing tools'});click(view,'Check this Mac');await flush();
 expect(app.call.mock.calls.at(-1)).toEqual(['worker_setup',{target:{host:'Studio-Mac-mini.local',folder:'/Users/fake/project',name:'Studio Mac mini'},action:'check'}]);
});
it('says which Macs were found over Tailscale and sets one up by its tailnet name',async()=>{
 const view=await opened([{name:'Office iMac',host:'office-imac.tail1234.ts.net',via:'tailscale'},{name:'Pool House iMac',host:'Pool-House-iMac.local',via:'network'}]);
 expect([...view.querySelectorAll('.worker-mac small')].map(s=>s.textContent)).toEqual(['office-imac.tail1234.ts.net, over Tailscale','Pool-House-iMac.local']);
 view.querySelectorAll<HTMLInputElement>('.worker-mac input')[0].click();
 view.querySelectorAll('input')[3].value='/Users/fake/project';
 app.call.mockResolvedValueOnce({phase:'missing',free_gb:42,tools:[],detail:'Missing tools'});click(view,'Check this Mac');await flush();
 expect(app.call.mock.calls.at(-1)).toEqual(['worker_setup',{target:{host:'office-imac.tail1234.ts.net',folder:'/Users/fake/project',name:'Office iMac'},action:'check'}]);
});
it('picks the only Mac found and looks only once, when setup is first opened',async()=>{
 const view=await opened([{name:'Pool House iMac',host:'Pool-House-iMac.local'}]);
 const {workerSetupShown}=await import('./workerSetup');workerSetupShown();await flush();
 expect(app.call.mock.calls.filter(c=>c[0]==='nearby_macs')).toHaveLength(1);
 expect(view.querySelector<HTMLInputElement>('.worker-mac input')!.checked).toBe(true);
 expect(address(view).value).toBe('Pool-House-iMac.local');
});
it('explains Remote Login when no Mac answers and still lets the person type an address',async()=>{
 const view=await opened(new Error('dns-sd failed'));
 expect(view.textContent).toContain('turn on Remote Login');
 expect(address(view).closest('label')!.hidden).toBe(false);
 app.call.mockResolvedValueOnce([{name:'Pool House iMac',host:'Pool-House-iMac.local'}]);click(view,'Look again');await flush();
 expect(view.querySelector('.worker-mac span')!.textContent).toBe('Pool House iMac');
});
it('keeps the swarm name and address on the Mac picked last, across a second look',async()=>{
 const two=[{name:'Pool House iMac',host:'Pool-House-iMac.local'},{name:'Studio Mac mini',host:'Studio-Mac-mini.local'}];
 const view=await opened(two);const nameInput=view.querySelector<HTMLInputElement>('input[placeholder="Worker swarm"]')!;
 const radios=()=>view.querySelectorAll<HTMLInputElement>('.worker-mac input');
 radios()[0].click();radios()[1].click();expect(nameInput.value).toBe('Studio Mac mini');
 app.call.mockResolvedValueOnce(two);click(view,'Look again');await flush();
 expect(radios()[1].checked).toBe(true);expect(address(view).value).toBe('Studio-Mac-mini.local');
 app.call.mockResolvedValueOnce([two[0]]);click(view,'Look again');await flush();
 expect(radios()[0].checked).toBe(true);expect(address(view).value).toBe('Pool-House-iMac.local');expect(nameInput.value).toBe('Pool House iMac');
 nameInput.value='My worker';nameInput.dispatchEvent(new Event('input'));
 app.call.mockResolvedValueOnce(two);click(view,'Look again');await flush();radios()[1].click();expect(nameInput.value).toBe('My worker');
});
it('shows the address field, filled in, when a picked Mac cannot be checked or none is picked',async()=>{
 const view=await opened([{name:'Pool House iMac',host:'Pool-House-iMac.local'},{name:'Studio Mac mini',host:'Studio-Mac-mini.local'}]);
 click(view,'Check this Mac');await flush();
 expect(address(view).closest('label')!.hidden).toBe(false);expect(view.textContent).toContain('Pick a Mac');
 view.querySelectorAll<HTMLInputElement>('.worker-mac input')[0].click();view.querySelectorAll<HTMLInputElement>('input[placeholder="~/Projects"]')[0].value='/Users/fake/p';
 const {workerSetup}=await import('./workerSetup');expect(workerSetup()).toBe(view);
 address(view).closest('label')!.hidden=true;
 app.call.mockRejectedValueOnce(new Error('ssh: permission denied'));click(view,'Check this Mac');await flush();
 expect(address(view).closest('label')!.hidden).toBe(false);expect(address(view).value).toBe('Pool-House-iMac.local');
});
it('forgets the swarm name it filled in when the picked Mac is gone, and says how to type another account',async()=>{
 const view=await opened([{name:'Pool House iMac',host:'Pool-House-iMac.local'},{name:'Studio Mac mini',host:'Studio-Mac-mini.local'}]);
 const nameInput=view.querySelector<HTMLInputElement>('input[placeholder="Worker swarm"]')!;
 view.querySelectorAll<HTMLInputElement>('.worker-mac input')[1].click();
 app.call.mockResolvedValueOnce([{name:'Pool House iMac',host:'Pool-House-iMac.local'},{name:'Attic Mac',host:'Attic-Mac.local'}]);click(view,'Look again');await flush();
 expect(nameInput.value).toBe('');expect(address(view).value).toBe('');
 view.querySelectorAll<HTMLInputElement>('.worker-mac input')[1].click();view.querySelector<HTMLInputElement>('input[placeholder="~/Projects"]')!.value='/Users/fake/p';
 app.call.mockRejectedValueOnce(new Error('ssh: permission denied'));click(view,'Check this Mac');await flush();
 expect(view.querySelector('.worker-error')!.textContent).toContain('name@address');
});
it('browses the picked Mac\'s folders and fills in the one chosen',async()=>{
 const view=await opened([{name:'Pool House iMac',host:'Pool-House-iMac.local'}]);
 app.call.mockResolvedValueOnce({path:'/Users/fake',folders:['Projects','Desktop']});click(view,'Choose a folder');await flush();
 expect(app.call.mock.calls.at(-1)).toEqual(['worker_folders',{host:'Pool-House-iMac.local',path:''}]);
 app.call.mockResolvedValueOnce({path:'/Users/fake/Projects',folders:['shop-app']});click(view,'Projects');await flush();
 expect(app.call.mock.calls.at(-1)?.[1]).toEqual({host:'Pool-House-iMac.local',path:'/Users/fake/Projects'});
 app.call.mockResolvedValueOnce({path:'/Users/fake/Projects/shop-app',folders:[]});click(view,'shop-app');await flush();
 expect(view.textContent).toContain('No folders inside this one.');
 app.call.mockResolvedValueOnce({path:'/Users/fake/Projects',folders:['shop-app']});click(view,'Up one folder');await flush();
 expect(app.call.mock.calls.at(-1)?.[1].path).toBe('/Users/fake/Projects');
 app.call.mockResolvedValueOnce({path:'/Users/fake/Projects/shop-app',folders:[]});click(view,'shop-app');await flush();
 click(view,'Use this folder');
 expect(view.querySelector<HTMLInputElement>('input[placeholder="~/Projects"]')!.value).toBe('/Users/fake/Projects/shop-app');
 expect(view.querySelector<HTMLElement>('.worker-browser')!.hidden).toBe(true);
});
it('asks for a Mac before browsing and explains a folder listing that fails',async()=>{
 const view=await opened([]);
 click(view,'Choose a folder');await flush();expect(view.textContent).toContain('Pick a Mac first.');
 expect(app.call.mock.calls.some(c=>c[0]==='worker_folders')).toBe(false);
 address(view).value='fake-worker.local';
 app.call.mockRejectedValueOnce(new Error('ssh failed'));click(view,'Choose a folder');await flush();
 expect(view.textContent).toContain("couldn't open folders on that Mac");
 expect(view.querySelector('.worker-browser .worker-pic, .worker-browser .code-block')).toBeNull();
});
it('drops a folder listing from one Mac when another is picked, and can start again from home',async()=>{
 const view=await opened([{name:'Pool House iMac',host:'Pool-House-iMac.local'},{name:'Studio Mac mini',host:'Studio-Mac-mini.local'}]);
 const radios=()=>view.querySelectorAll<HTMLInputElement>('.worker-mac input');radios()[0].click();
 let late!:(v:unknown)=>void;app.call.mockReturnValueOnce(new Promise(r=>late=r));click(view,'Choose a folder');
 radios()[1].click();late({path:'/Users/pool',folders:['PoolOnly']});await flush();
 expect(view.textContent).not.toContain('PoolOnly');expect(view.querySelector<HTMLElement>('.worker-browser')!.hidden).toBe(true);
 view.querySelector<HTMLInputElement>('input[placeholder="~/Projects"]')!.value='/Users/me/not-yet';
 app.call.mockRejectedValueOnce(new Error('exit 3'));click(view,'Choose a folder');await flush();
 app.call.mockResolvedValueOnce({path:'/Users/studio',folders:['Projects']});click(view,'Start from the home folder');await flush();
 expect(app.call.mock.calls.at(-1)).toEqual(['worker_folders',{host:'Studio-Mac-mini.local',path:''}]);expect(view.textContent).toContain('/Users/studio');
});
it('closes the folder browser when an address is typed, and goes up from a folder that fails',async()=>{
 const view=await opened([]);address(view).value='fake-worker.local';
 app.call.mockResolvedValueOnce({path:'/Users/fake',folders:['gone']});click(view,'Choose a folder');await flush();
 app.call.mockRejectedValueOnce(new Error('exit 3'));click(view,'gone');await flush();
 expect(view.textContent).toContain('that the folder exists there');
 app.call.mockResolvedValueOnce({path:'/Users/fake',folders:[]});click(view,'Up one folder');await flush();
 expect(app.call.mock.calls.at(-1)?.[1]).toEqual({host:'fake-worker.local',path:'/Users/fake'});
 address(view).value='other.local';address(view).dispatchEvent(new Event('input'));
 expect(view.querySelector<HTMLElement>('.worker-browser')!.hidden).toBe(true);
 app.call.mockRejectedValueOnce(new Error('ssh'));click(view,'Choose a folder');await flush();
 expect(view.textContent).not.toContain('folder exists');expect(view.textContent).not.toContain('Start from the home folder');
});
it('treats a typed relative folder as the home folder, with no way up from a failure',async()=>{
 const view=await opened([]);address(view).value='fake-worker.local';
 view.querySelector<HTMLInputElement>('input[placeholder="~/Projects"]')!.value='projects';
 app.call.mockRejectedValueOnce(new Error('ssh'));click(view,'Choose a folder');await flush();
 expect(app.call.mock.calls.at(-1)?.[1]).toEqual({host:'fake-worker.local',path:''});
 expect(view.textContent).not.toContain('Up one folder');
});
describe('Claude sign-in code draft',()=>{
 const claude={phase:'signin',provider:'claude',free_gb:40,tools:[],detail:'Sign in',url:'https://claude.ai/oauth/authorize?fake=1'};
 const codeInput=(view:HTMLElement)=>view.querySelector<HTMLInputElement>('input[aria-label="Claude sign-in code"]')!;
 async function signin(){const view=await form();app.call.mockResolvedValueOnce(claude);click(view,'Check this Mac');await flush();return view;}
 it('keeps a half-typed code, its element and focus through a slow answer and its redraw',async()=>{
  const view=await signin();const input=codeInput(view);input.focus();input.value='half-ty';
  let fail!:(e:unknown)=>void;app.call.mockReturnValueOnce(new Promise((_,r)=>fail=r));click(view,'Complete Claude sign-in');await flush();
  expect(codeInput(view)).toBe(input);expect(input.value).toBe('half-ty');
  input.focus();fail(new Error('exchange failed'));await flush();
  expect(codeInput(view)).toBe(input);expect(input.value).toBe('half-ty');expect(document.activeElement).toBe(input);
 });
 it('keeps a selection made backwards through a redraw, with the end that moves',async()=>{
  const view=await signin();const input=codeInput(view);input.value='half-typed';
  let fail!:(e:unknown)=>void;app.call.mockReturnValueOnce(new Promise((_,r)=>fail=r));click(view,'Complete Claude sign-in');await flush();
  input.focus();input.setSelectionRange(2,6,'backward');fail(new Error('exchange failed'));await flush();
  expect(document.activeElement).toBe(input);
  expect([input.selectionStart,input.selectionEnd,input.selectionDirection]).toEqual([2,6,'backward']);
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
  expect(input.value).toBe('');expect(codeInput(view)).toBeNull();
  expect(view.querySelector('.worker-signin h4')!.textContent).toBe('Finishing your Claude sign-in for fake-worker.local');
 });
 it('keeps a code corrected while the earlier one is being exchanged',async()=>{
  const view=await signin();const input=codeInput(view);input.value='typo-code';
  let finish!:(v:unknown)=>void;app.call.mockReturnValueOnce(new Promise(r=>finish=r));click(view,'Complete Claude sign-in');await flush();
  input.value='fixed-code';finish({...claude,detail:'Exchanging the code'});await flush();
  expect(input.value).toBe('fixed-code');expect(codeInput(view)).toBe(input);expect(buttons(view)).toContain('Complete Claude sign-in');
 });
 it('drops the code whenever the Claude step goes away',async()=>{
  const view=await signin();const input=codeInput(view);input.value='stale';
  let finish!:(v:unknown)=>void;app.call.mockReturnValueOnce(new Promise(r=>finish=r));click(view,'Complete Claude sign-in');await flush();
  input.value='newer';finish({phase:'signin',provider:'codex',free_gb:40,tools:[],detail:'Sign in to Codex'});await flush();
  expect(input.value).toBe('');
 });
 it('drops the code when another Mac is chosen',async()=>{
  const view=await signin();const input=codeInput(view);input.value='half';click(view,'Choose another Mac');
  expect(input.value).toBe('');
 });
 it('clears the code on cancel and ignores the late answer it cancelled',async()=>{
  const view=await signin();const input=codeInput(view);input.value='again';
  let finish!:(v:unknown)=>void;app.call.mockReturnValueOnce(new Promise(r=>finish=r));click(view,'Complete Claude sign-in');await flush();
  app.call.mockResolvedValueOnce({phase:'blocked',free_gb:0,tools:[],detail:'Cancelled'});click(view,'Cancel setup');await flush();
  expect(input.value).toBe('');
  finish(claude);await flush();
  expect(view.textContent).toContain('Cancelled');expect(codeInput(view)).toBeNull();expect(input.value).toBe('');
 });
 it('clears the code on cancel even when the cancel request fails',async()=>{
  const view=await signin();const input=codeInput(view);input.value='half';
  app.call.mockReturnValueOnce(new Promise(()=>{}));click(view,'Complete Claude sign-in');await flush();
  app.call.mockRejectedValueOnce(new Error('cancel failed'));click(view,'Cancel setup');await flush();
  expect(codeInput(view)).toBe(input);expect(input.value).toBe('');
 });
});
describe('plain-words sign-in',()=>{
 const codex={phase:'signin',provider:'codex',free_gb:40,tools:[],detail:'Sign in',code:'FAKE-CODE',url:'https://auth.openai.com/codex/device'};
 it('names the app and the Mac picked from the list, with one button and no check buttons',async()=>{
  const view=await opened([{name:'Pool House iMac',host:'Pool-House-iMac.local'}]);
  view.querySelector<HTMLInputElement>('input[placeholder="~/Projects"]')!.value='/Users/fake/p';
  app.call.mockResolvedValueOnce({phase:'signin',provider:'codex',free_gb:40,tools:[],detail:'Tools are ready.'});click(view,'Check this Mac');await flush();
  const inStep=[...view.querySelectorAll('.worker-signin button')].map(b=>b.textContent);
  expect(inStep).toEqual(['Sign in to Codex for Pool House iMac']);
  expect(view.textContent).toContain('ChatGPT account');
  expect(buttons(view)).not.toContain('Check again');expect(buttons(view)).not.toContain('Check sign-in');
 });
 it('keeps Open the sign-in page working while Yoke checks for the sign-in, and copies the code',async()=>{
  const poll=polls();
  const writeText=vi.fn(async()=>{});vi.stubGlobal('navigator',{...navigator,clipboard:{writeText}});
  try {
   const view=await form();app.call.mockResolvedValueOnce(codex);click(view,'Check this Mac');await flush();
   const reopen=()=>[...view.querySelectorAll<HTMLButtonElement>('.worker-signin button')].find(b=>b.textContent==='Open the sign-in page again')!;
   const before=reopen();
   // A check that hasn't answered yet: the step stays usable, and its link is the same button.
   let answer!:(v:unknown)=>void;app.call.mockReturnValueOnce(new Promise(r=>answer=r));await poll.next();
   expect(reopen().disabled).toBe(false);
   app.call.mockResolvedValueOnce(undefined);reopen().click();await flush();
   expect(app.call).toHaveBeenLastCalledWith('open_url',{url:'https://auth.openai.com/codex/device'});
   // Nothing that acts on the worker starts on top of that check.
   const sent=app.call.mock.calls.length;click(view,'Check this Mac');await flush();
   expect(app.call.mock.calls.length).toBe(sent);
   answer(codex);await flush();
   expect(reopen()).toBe(before);
   // The code has a Copy button beside it.
   view.querySelector<HTMLButtonElement>('.worker-code-copy')!.click();await flush();
   expect(writeText).toHaveBeenCalledWith('FAKE-CODE');
   // The Mac's address has one beside its name.
   view.querySelector<HTMLButtonElement>('.worker-mac-copy')!.click();await flush();
   expect(writeText).toHaveBeenLastCalledWith('fake-worker.local');
   // And the step says the sign-in is done here, not on the worker.
   expect(view.querySelector('.worker-signin')!.textContent).toContain('in your browser on this Mac');
  } finally {poll.stop();vi.unstubAllGlobals();}
 });
 it('shows the step instead of the Mac\'s own sign-in line, which says the same thing',async()=>{
  const poll=polls();
  try {
   const view=await form();app.call.mockResolvedValueOnce({...codex,detail:'Waiting for you to sign in to Codex in your browser.'});click(view,'Check this Mac');await flush();
   expect(view.textContent).not.toContain('Waiting for you to sign in');expect(view.textContent).toContain('Sign in to Codex for fake-worker.local');
   app.call.mockResolvedValueOnce({phase:'ready',free_gb:40,tools:[],detail:'Signed in. Ready to start agents.'});app.call.mockReturnValueOnce(new Promise(()=>{}));await poll.next();
   expect(view.textContent).toContain('Signed in. Ready to start agents.');
  } finally {poll.stop();}
 });
 it('waits on its own for a sign-in already under way, and offers to keep checking once it stops',async()=>{
  const poll=polls();
  try {
   const view=await form();app.call.mockResolvedValueOnce(codex);click(view,'Check this Mac');await flush();
   expect(poll.count()).toBe(1);expect(view.textContent).toContain('checks on its own');
   const now=Date.now();const clock=vi.spyOn(Date,'now').mockReturnValue(now+600_001);
   await poll.next();clock.mockRestore();
   expect(view.textContent).toContain('stopped checking for your sign-in');
   expect(buttons(view)).toContain('Sign in to Codex for fake-worker.local');
   app.call.mockResolvedValueOnce(codex);app.call.mockResolvedValueOnce(undefined);click(view,'Sign in to Codex for fake-worker.local');await flush();
   expect(view.textContent).toContain('checks on its own');expect(view.textContent).not.toContain('stopped checking');
   const later=Date.now();const clock2=vi.spyOn(Date,'now').mockReturnValue(later+600_001);await poll.next();clock2.mockRestore();
   app.call.mockResolvedValueOnce(codex);click(view,'Keep checking');await flush();
   expect(app.call.mock.calls.at(-1)?.[1].action).toBe('status');
   expect(view.textContent).toContain('checks on its own');expect(buttons(view)).not.toContain('Keep checking');
   expect(poll.count()).toBe(3);
  } finally {poll.stop();}
 });
 it('says it stopped, and lets the person keep checking, when a check fails while waiting',async()=>{
  const poll=polls();
  try {
   const view=await form();app.call.mockResolvedValueOnce(codex);click(view,'Check this Mac');await flush();
   app.call.mockRejectedValueOnce(new Error('ssh dropped'));await poll.next();
   expect(view.textContent).not.toContain('checks on its own');expect(view.textContent).toContain('stopped checking for your sign-in');
   app.call.mockRejectedValueOnce(new Error('ssh dropped'));click(view,'Keep checking');await flush();
   expect(buttons(view)).toContain('Keep checking');
   app.call.mockResolvedValueOnce(codex);click(view,'Keep checking');await flush();
   expect(view.textContent).toContain('checks on its own');expect(poll.count()).toBe(2);
  } finally {poll.stop();}
 });
 it('keeps an accepted Claude code accepted when a check fails during the exchange, and starts fresh after cancel',async()=>{
  const poll=polls();
  try {
   const claude={...codex,provider:'claude',code:undefined};
   const view=await form();app.call.mockResolvedValueOnce(claude);click(view,'Check this Mac');await flush();
   view.querySelector<HTMLInputElement>('input[aria-label="Claude sign-in code"]')!.value='fake-once#state';
   app.call.mockResolvedValueOnce(claude);click(view,'Complete Claude sign-in');await flush();
   app.call.mockRejectedValueOnce(new Error('ssh dropped'));await poll.next();
   expect(view.textContent).toContain('stopped checking for your sign-in');expect(buttons(view)).toContain('Keep checking');
   expect(buttons(view)).not.toContain('Complete Claude sign-in');
   app.call.mockResolvedValueOnce(claude);click(view,'Keep checking');await flush();
   expect(app.call.mock.calls.at(-1)?.[1].action).toBe('status');expect(view.textContent).toContain('Finishing your Claude sign-in');
   app.call.mockRejectedValueOnce(new Error('ssh dropped'));await poll.next();
   app.call.mockResolvedValueOnce({phase:'missing',free_gb:40,tools:[],detail:'Cancelled'});click(view,'Cancel setup');await flush();
   app.call.mockResolvedValueOnce(codex);click(view,'Set up this Mac');await flush();
   expect(view.textContent).toContain('checks on its own');
  } finally {poll.stop();}
 });
 it('says so when the browser cannot be opened',async()=>{
  const poll=polls();
  try {
   const view=await form();app.call.mockResolvedValueOnce({...codex,code:undefined,url:undefined});click(view,'Check this Mac');await flush();
   app.call.mockResolvedValueOnce(codex);app.call.mockRejectedValueOnce(new Error('no browser'));
   click(view,'Sign in to Codex for fake-worker.local');await flush();
   expect(view.textContent).toContain("couldn't open your browser");
   app.call.mockResolvedValueOnce(codex);await poll.next();
   expect(view.textContent).toContain("couldn't open your browser");
   app.call.mockResolvedValueOnce(undefined);click(view,'Open the sign-in page again');await flush();
   expect(view.textContent).not.toContain("couldn't open your browser");
  } finally {poll.stop();}
 });
 it('drops a Claude code once the Mac reports it is ready',async()=>{
  const view=await form();app.call.mockResolvedValueOnce({...codex,provider:'claude',code:undefined});click(view,'Check this Mac');await flush();
  const input=view.querySelector<HTMLInputElement>('input[aria-label="Claude sign-in code"]')!;input.value='typed';
  app.call.mockResolvedValueOnce({phase:'ready',provider:'claude',free_gb:40,tools:[],detail:'Ready'});click(view,'Check this Mac');await flush();
  expect(input.value).toBe('');
 });
});
const REMOTE_LOGIN_OFF="Remote Login is off on that Mac. Turn it on in System Settings → General → Sharing → Remote Login. Remote Management and Screen Sharing don't let Yoke in.";
it('shows where Remote Login is, and its one line, when a folder listing finds it off',async()=>{
 const view=await opened([]);address(view).value='fake-worker.local';
 app.call.mockRejectedValueOnce({kind:'refused',message:REMOTE_LOGIN_OFF});click(view,'Choose a folder');await flush();
 const browser=view.querySelector<HTMLElement>('.worker-browser')!;
 expect(browser.textContent).toContain(REMOTE_LOGIN_OFF);expect(browser.textContent).not.toContain("couldn't open folders");
 expect(browser.querySelector('.worker-pic')!.getAttribute('aria-label')).toBe('System Settings, General, Sharing, with Remote Login turned on');
 expect(browser.querySelector('.worker-pic-row.on')!.textContent).toBe('Remote Login');
 expect(browser.querySelector('.code-block code')!.textContent).toBe('sudo systemsetup -setremotelogin on');
});
it('offers the key line for a turned-down sign-in, and no fix for a Mac that is asleep',async()=>{
 const view=await form();const fix=()=>view.querySelector<HTMLElement>('.worker-fix')!;
 app.call.mockRejectedValueOnce({kind:'refused',message:"That Mac turned down the sign-in. Check the account name before the @. If it's right, that Mac doesn't accept this Mac's key yet."});
 click(view,'Check this Mac');await flush();
 expect(view.querySelector('.worker-error')!.textContent).toContain('That Mac turned down the sign-in.');
 expect(fix().querySelector('code')!.textContent).toContain('ssh-copy-id -i ~/.ssh/id_ed25519.pub fake-worker.local');
 expect(fix().querySelector('.worker-pic')).toBeNull();
 app.call.mockRejectedValueOnce({kind:'refused',message:"That Mac didn't answer. It may be asleep, turned off or on another network. Wake it, then try again."});
 click(view,'Check this Mac');await flush();
 expect(view.querySelector('.worker-error')!.textContent).toContain("That Mac didn't answer.");
 expect(fix().children.length).toBe(0);
});

describe('a Mac Yoke has never reached', () => {
 const fp='SHA256:q2B8m3cT7yVx1LkPz0FhR9wJdA6sNeUoGi4XbM5tKc';
 it('shows where a key already trusted under another name is saved, with its fingerprint, the command to check it, and Trust', async () => {
  const view=await form();
  app.contact.mockResolvedValueOnce({...ready,step:'trust',fingerprint:fp,key_type:'ssh-ed25519',known_key:true,known_as:'100.64.0.7'});
  click(view,'Check this Mac');await flush();
  expect([view.querySelector('.worker-contact-step h4 + p')!.textContent!.startsWith('The key fake-worker.local (fake-worker.local) offers is already trusted here as 100.64.0.7.'), view.querySelector('.worker-fingerprint')!.textContent, view.querySelector('.worker-key-command code')?.textContent, buttons(view).includes('Trust this Mac')]).toEqual([true, fp, 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub', true]);
 });
 it('shows the key it offers, trusts it only at the press, then asks for the password once and goes on to the check', async () => {
  const view=await form();
  app.contact.mockResolvedValueOnce({...ready,step:'trust',fingerprint:fp,key_type:'ssh-ed25519'});
  click(view,'Check this Mac');await flush();
  expect(view.querySelector('.worker-contact h4')!.textContent).toBe('Is this your fake-worker.local?');
  expect(view.querySelector('.worker-fingerprint')!.textContent).toBe(fp);
  expect(view.querySelector('.worker-key-command code')!.textContent).toBe('ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub');
  expect(app.call).not.toHaveBeenCalled();
  app.contact.mockResolvedValueOnce({...ready,step:'login',undo:['trust']});
  click(view,'Trust this Mac');await flush();
  expect(app.contact.mock.calls.at(-1)).toEqual(['worker_trust',{host:'fake-worker.local',fingerprint:fp}]);
  expect(view.querySelector('.worker-contact h4')!.textContent).toBe('Let this Mac connect to fake-worker.local');
  expect(buttons(view)).toContain("Forget this Mac's key");
  click(view,'Connect');await flush();
  expect(view.textContent).toContain('Type the password');
  expect(app.contact.mock.calls.filter(c=>c[0]==='worker_authorize')).toEqual([]);
  const field=view.querySelector<HTMLInputElement>('.worker-password')!;field.value='pw';
  app.contact.mockResolvedValueOnce({...ready,undo:['authorize']});
  app.call.mockResolvedValueOnce({phase:'missing',free_gb:42,tools:[{id:'Codex',ready:false}],detail:'Missing tools'});
  click(view,'Connect');await flush();
  expect(app.contact.mock.calls.filter(c=>c[0]==='worker_authorize')).toEqual([['worker_authorize',{host:'fake-worker.local',password:'pw'}]]);
  expect([field.value,field.isConnected],'the password leaves the field once sent').toEqual(['',false]);
  expect(app.call.mock.calls.filter(c=>c[0]==='worker_setup').map(c=>c[1].action)).toEqual(['check']);
  expect(view.textContent).toContain('42.0 GB');
  expect(view.querySelector('.worker-contact h4')).toBeNull();
  expect(buttons(view)).toContain('Remove this Mac\'s key there');
  app.call.mockResolvedValueOnce({phase:'missing',free_gb:42,tools:[],detail:'Missing tools'});
  click(view,'Check again');await flush();
  expect(app.contact.mock.calls.filter(c=>c[0]==='worker_contact').length,'a ready Mac is not asked again').toBe(1);
 });
 it('asks to trust the key before making ~/Projects when the folder is left empty', async () => {
  const view=await form();
  const folderInput=view.querySelector<HTMLInputElement>('input[placeholder="~/Projects"]')!;
  folderInput.value='';
  app.contact.mockResolvedValueOnce({...ready,step:'trust',fingerprint:fp,key_type:'ssh-ed25519'});
  click(view,'Check this Mac');await flush();
  expect(view.querySelector('.worker-contact h4')!.textContent).toBe('Is this your fake-worker.local?');
  expect(app.call).not.toHaveBeenCalled();
  expect(view.querySelector('.worker-error')!.textContent).toBe('');
  app.contact.mockResolvedValueOnce({...ready,step:'login',undo:['trust']});
  click(view,'Trust this Mac');await flush();
  // A Mac that still asks for a password lets this Mac's key in first; nothing is made there yet.
  expect(app.call).not.toHaveBeenCalled();
  view.querySelector<HTMLInputElement>('.worker-password')!.value='pw';
  app.contact.mockResolvedValueOnce({...ready,undo:['authorize']});
  app.call.mockResolvedValueOnce({path:'/Users/fake/Projects',made:true});
  app.call.mockResolvedValueOnce({phase:'ready',free_gb:40,tools:[],detail:'Ready'});
  click(view,'Connect');await flush();
  expect(app.call.mock.calls.map(c=>c[0])).toEqual(['worker_default_folder','worker_setup']);
  expect(app.call.mock.calls[1][1].target.folder).toBe('/Users/fake/Projects');
  expect(app.contact.mock.calls.filter(c=>c[0]==='worker_contact').length).toBe(1);
 });
 it("refuses a Mac whose key changed before making ~/Projects there", async () => {
  const view=await form();
  view.querySelector<HTMLInputElement>('input[placeholder="~/Projects"]')!.value='';
  app.contact.mockResolvedValueOnce({...ready,step:'changed'});
  click(view,'Check this Mac');await flush();
  expect(view.textContent).toContain("won't connect until you check why");
  expect(app.call).not.toHaveBeenCalled();
 });
 it('asks an unreachable Mac again on the next check', async () => {
  const view=await form();
  app.contact.mockResolvedValueOnce({...ready,step:'unreachable'});
  app.call.mockRejectedValueOnce({kind:'unreachable',message:'no route'});
  click(view,'Check this Mac');await flush();
  app.contact.mockResolvedValueOnce({...ready,step:'trust',fingerprint:fp,key_type:'ssh-ed25519'});
  click(view,'Check this Mac');await flush();
  expect(view.querySelector('.worker-contact h4')!.textContent).toBe('Is this your fake-worker.local?');
 });
 it('clears the password as it is sent, and shows the undo when a failed connect still added the key', async () => {
  const view=await form();
  app.contact.mockResolvedValueOnce({...ready,step:'login'});
  click(view,'Check this Mac');await flush();
  const field=view.querySelector<HTMLInputElement>('.worker-password')!;field.value='pw';
  app.contact.mockRejectedValueOnce({kind:'refused',message:"This Mac's key is on that Mac now, but that Mac still asks for a password."});
  app.contact.mockResolvedValueOnce({...ready,step:'login',undo:['authorize']});
  click(view,'Connect');await flush();
  expect(field.value).toBe('');
  expect(view.textContent).toContain('still asks for a password');
  expect(buttons(view)).toContain("Remove this Mac's key there");
 });
 it("keeps to 'I'll set up the key myself' when the folder is left empty", async () => {
  const view=await form();
  view.querySelector<HTMLInputElement>('input[placeholder="~/Projects"]')!.value='';
  app.contact.mockResolvedValueOnce({...ready,step:'login'});
  click(view,'Check this Mac');await flush();
  expect(app.call).not.toHaveBeenCalled();
  app.call.mockResolvedValueOnce({path:'/Users/fake/Projects',made:false});
  app.call.mockResolvedValueOnce({phase:'ready',free_gb:40,tools:[],detail:'Ready'});
  click(view,"I'll set up the key myself");await flush();
  expect(app.call.mock.calls.map(c=>c[0])).toEqual(['worker_default_folder','worker_setup']);
  expect(app.contact.mock.calls.filter(c=>c[0]==='worker_contact').length,'the password step isn\'t asked again').toBe(1);
  expect(view.querySelector('.worker-password')).toBeNull();
 });
 it.each([['proxied','through another machine'],['not_own_key','shared list'],['lists_apart','check together'],['known_hosts_command','KnownHostsCommand'],['keys_unread','every key'],[{cant_check:'/etc/ssh/ssh_known_hosts'},'read /etc/ssh/ssh_known_hosts,'],[{folder:'/etc/ssh/ssh_known_hosts'},'/etc/ssh/ssh_known_hosts is a folder']] as const)('never asks for a password a Mac would refuse (%s)', async (no_password, says) => {
  const view=await form();
  app.contact.mockResolvedValueOnce({...ready,step:'own_key',no_password});
  click(view,'Check this Mac');await flush();
  expect(view.querySelector('.worker-contact h4')!.textContent).toBe("Set up this Mac's key on fake-worker.local yourself");
  expect(view.querySelector('.worker-contact')!.textContent).toContain(says);
  expect(view.querySelector('.worker-password'),'no password field').toBeNull();
  expect(buttons(view)).not.toContain('Connect');
  app.call.mockRejectedValueOnce({kind:'unreachable',message:'Permission denied'});
  click(view,"I'll set up the key myself");await flush();
  expect(app.call.mock.calls.filter(c=>c[0]==='worker_setup').map(c=>c[1].action)).toEqual(['check']);
  expect(app.contact.mock.calls.filter(c=>c[0]==='worker_authorize')).toEqual([]);
 });
 it('drops the password step as soon as another Mac is typed, and never sends the password to the one checked before', async () => {
  const view=await form();
  app.contact.mockResolvedValueOnce({...ready,step:'login'});
  click(view,'Check this Mac');await flush();
  const field=view.querySelector<HTMLInputElement>('.worker-password')!;field.value='pw';
  const connect=[...view.querySelectorAll<HTMLButtonElement>('button')].find(b=>b.textContent==='Connect')!;
  const address=view.querySelectorAll<HTMLInputElement>('input')[0];
  address.value='other-worker.local';address.dispatchEvent(new Event('input'));
  expect(view.querySelector('.worker-password'),'the step goes at once').toBeNull();
  expect(field.value,'the typed password goes with it').toBe('');
  expect(buttons(view)).not.toContain('Connect');
  field.value='pw';connect.click();await flush();
  expect(app.contact.mock.calls.filter(c=>c[0]==='worker_authorize'),'a Connect left over from the other Mac sends nothing').toEqual([]);
 });
 it('lets a Mac that takes no password go on to setup\'s own check', async () => {
  const view=await form();
  app.contact.mockResolvedValueOnce({...ready,step:'login'});
  click(view,'Check this Mac');await flush();
  app.call.mockRejectedValueOnce({kind:'unreachable',message:'Permission denied'});
  click(view,"I'll set up the key myself");await flush();
  expect(app.call.mock.calls.filter(c=>c[0]==='worker_setup').map(c=>c[1].action)).toEqual(['check']);
  expect(app.contact.mock.calls.filter(c=>c[0]==='worker_contact').length).toBe(1);
 });
 it('refuses to go on with a Mac whose key changed, and offers no way to trust it', async () => {
  const view=await form();
  app.contact.mockResolvedValueOnce({...ready,step:'changed'});
  click(view,'Check this Mac');await flush();
  expect(view.textContent).toContain("won't connect until you check why");
  expect(buttons(view)).not.toContain('Trust this Mac');
  expect(app.call).not.toHaveBeenCalled();
 });
 it('gives a Mac behind a proxy one copyable command and Check again, never Trust', async () => {
  const view=await form();
  app.contact.mockResolvedValueOnce({...ready,step:'proxied'});
  click(view,'Check this Mac');await flush();
  expect(view.querySelector('.worker-first-ssh code')!.textContent).toBe('ssh -- fake-worker.local true');
  expect(buttons(view)).not.toContain('Trust this Mac');
  app.call.mockResolvedValueOnce({phase:'ready',free_gb:40,tools:[],detail:'Ready'});
  click(view,'Check again');await flush();
  expect(app.call.mock.calls.filter(c=>c[0]==='worker_setup').map(c=>c[1].action)).toEqual(['check']);
 });
 it("offers neither undo while that Mac's workers run", async () => {
  const view=await form();
  app.contact.mockResolvedValue({...ready,undo:['authorize']});
  app.call.mockResolvedValueOnce({phase:'running',free_gb:40,tools:[],detail:'Workers running'});
  click(view,'Check this Mac');await flush();
  expect(buttons(view)).not.toContain("Forget this Mac's key");
  expect(buttons(view)).not.toContain("Remove this Mac's key there");
 });
 it('clears a check made before an undo', async () => {
  const view=await form();
  app.contact.mockResolvedValue({...ready,undo:['authorize']});
  app.call.mockResolvedValueOnce({phase:'ready',free_gb:40,tools:[],detail:'Ready'});
  click(view,'Check this Mac');await flush();
  expect(view.textContent).toContain('Ready');
  app.contact.mockResolvedValueOnce({...ready,step:'login',undo:['trust']});
  click(view,"Remove this Mac's key there");await flush();
  expect(view.textContent).not.toContain('Ready');
  expect(view.querySelector('.worker-contact h4')!.textContent).toBe('Let this Mac connect to fake-worker.local');
 });
});

describe('a check with no folder chosen',()=>{
 const empty=async()=>{const view=await form();view.querySelector<HTMLInputElement>('input[placeholder="~/Projects"]')!.value='';return view;};
 it('makes ~/Projects on that Mac and checks it there',async()=>{
  const view=await empty();
  app.call.mockResolvedValueOnce({path:'/Users/fake/Projects',made:true});
  app.call.mockResolvedValueOnce({phase:'ready',free_gb:40,tools:[],detail:'Ready'});
  click(view,'Check this Mac');await flush();
  expect(app.call.mock.calls[0]).toEqual(['worker_default_folder',{host:'fake-worker.local'}]);
  expect(app.call.mock.calls[1]).toEqual(['worker_setup',{target:{host:'fake-worker.local',folder:'/Users/fake/Projects',name:'Worker'},action:'check'}]);
  expect(view.querySelector<HTMLInputElement>('input[placeholder="~/Projects"]')!.value).toBe('/Users/fake/Projects');
  expect(view.querySelector('.worker-made-folder')!.textContent).toBe("Yoke made /Users/fake/Projects on fake-worker.local for this swarm's projects.");
 });
 it('says nothing was made when ~/Projects was already there',async()=>{
  const view=await empty();
  app.call.mockResolvedValueOnce({path:'/Users/fake/Projects',made:false});
  app.call.mockResolvedValueOnce({phase:'ready',free_gb:40,tools:[],detail:'Ready'});
  click(view,'Check this Mac');await flush();
  expect(view.querySelector('.worker-made-folder')!.textContent).toBe('');
  expect(app.call.mock.calls[1][1].target.folder).toBe('/Users/fake/Projects');
 });
 it('stops before checking when the folder can\'t be made, and says so',async()=>{
  const view=await empty();
  app.call.mockRejectedValueOnce({kind:'refused',message:"Yoke couldn't make a Projects folder on that Mac. Choose a folder instead."});
  click(view,'Check this Mac');await flush();
  expect(app.call.mock.calls.map(c=>c[0])).toEqual(['worker_default_folder']);
  expect(view.querySelector('.worker-error')!.textContent).toBe("Yoke couldn't make a Projects folder on that Mac. Choose a folder instead.");
  expect(view.querySelector<HTMLInputElement>('input[placeholder="~/Projects"]')!.disabled).toBe(false);
 });
 it('shows the fix for a refusal while it makes ~/Projects, and clears it on the next check',async()=>{
 const view=await empty();const fix=()=>view.querySelector<HTMLElement>('.worker-fix')!;
 app.call.mockRejectedValueOnce({kind:'refused',message:REMOTE_LOGIN_OFF});
 click(view,'Check this Mac');await flush();
 expect(app.call.mock.calls.map(c=>c[0])).toEqual(['worker_default_folder']);
 expect(view.querySelector('.worker-error')!.textContent).toBe(REMOTE_LOGIN_OFF);
 expect(fix().querySelector('.code-block code')!.textContent).toBe('sudo systemsetup -setremotelogin on');
 app.call.mockRejectedValueOnce({kind:'refused',message:"That Mac didn't answer. It may be asleep, turned off or on another network. Wake it, then try again."});
 click(view,'Check this Mac');await flush();
 expect(fix().children.length).toBe(0);
 });
 it('keeps a raw error off the screen when the Mac can\'t be reached for the folder',async()=>{
  const view=await empty();
  app.call.mockRejectedValueOnce({kind:'failed',message:'command failed: ssh: raw stderr'});
  click(view,'Check this Mac');await flush();
  expect(view.querySelector('.worker-error')!.textContent).toBe("Yoke couldn't reach that Mac to get ~/Projects ready. Check the connection and try again. If your account name is different on that Mac, type its address as name@address.");
  expect(view.textContent).not.toContain('raw stderr');
 });
 it('opens the address field on a picked Mac it can\'t reach, as a failed check does',async()=>{
  const view=await opened([{name:'Pool House iMac',host:'Pool-House-iMac.local'}]);
  app.call.mockRejectedValueOnce(new Error('ssh: permission denied'));
  click(view,'Check this Mac');await flush();
  expect(address(view).closest('label')!.hidden).toBe(false);
  expect(view.querySelector('.worker-error')!.textContent).toContain('name@address');
 });
 it('drops the note about the folder it made once the person types another',async()=>{
  const view=await empty();
  app.call.mockResolvedValueOnce({path:'/Users/fake/Projects',made:true});
  app.call.mockResolvedValueOnce({phase:'ready',free_gb:40,tools:[],detail:'Ready'});
  click(view,'Check this Mac');await flush();
  const input=view.querySelector<HTMLInputElement>('input[placeholder="~/Projects"]')!;
  click(view,'Choose another Mac');
  input.value='/Users/fake/apps';input.dispatchEvent(new Event('input'));
  expect(view.querySelector('.worker-made-folder')!.textContent).toBe('');
 });
 it('offers no Cancel setup while it asks for the folder, since nothing of setup runs yet',async()=>{
  const view=await empty();
  let answer!:(v:unknown)=>void;app.call.mockReturnValueOnce(new Promise(r=>answer=r));
  click(view,'Check this Mac');await flush();
  expect(view.querySelector<HTMLElement>('.worker-error')!.textContent).toBe('Getting ~/Projects ready on fake-worker.local…');
  expect([...view.querySelectorAll('button')].find(b=>b.textContent==='Cancel setup')!.hidden).toBe(true);
  app.call.mockResolvedValueOnce({phase:'ready',free_gb:40,tools:[],detail:'Ready'});
  answer({path:'/Users/fake/Projects',made:true});await flush();
  expect(app.call.mock.calls.map(c=>c[0])).toEqual(['worker_default_folder','worker_setup']);
 });
 it('works it out again on another Mac, but keeps a folder the person chose',async()=>{
  const view=await opened([{name:'Pool House iMac',host:'Pool-House-iMac.local'},{name:'Studio Mac mini',host:'Studio-Mac-mini.local'}]);
  const radios=()=>view.querySelectorAll<HTMLInputElement>('.worker-mac input');
  const folderInput=view.querySelector<HTMLInputElement>('input[placeholder="~/Projects"]')!;
  radios()[0].click();
  app.call.mockResolvedValueOnce({path:'/Users/pool/Projects',made:true});
  app.call.mockRejectedValueOnce(new Error('ssh'));
  click(view,'Check this Mac');await flush();
  expect(folderInput.value).toBe('/Users/pool/Projects');
  radios()[1].click();
  expect(folderInput.value).toBe('');expect(view.querySelector('.worker-made-folder')!.textContent).toBe('');
  folderInput.value='/Users/studio/apps';radios()[0].click();
  expect(folderInput.value).toBe('/Users/studio/apps');
 });
});
it("says a tool setup installed for Yoke is Yoke's, with its folder on hover, and leaves the Mac's own tools plain",async()=>{
 const view=await form();app.call.mockResolvedValueOnce({phase:'ready',free_gb:40,tools:[{id:'Codex',ready:true,for_yoke:true},{id:'Rust',ready:true},{id:'Swarm engine',ready:false,for_yoke:true}],detail:'Ready'});click(view,'Check this Mac');await flush();
 const rows=[...view.querySelectorAll('.worker-tools li')];
 expect(rows.map(r=>r.textContent)).toEqual(['ReadyCodex · installed for Yoke','ReadyRust','NeededSwarm engine']);
 expect(rows[0].querySelector<HTMLElement>('.worker-private')!.title).toBe('~/.local/share/yoke-worker');
});
it("says when setup left Yoke's own swarm engine there as it is, at the sign-in step too",async()=>{
 const kept="newer than this Yoke's, so left as it is";
 const view=await form();app.call.mockResolvedValueOnce({phase:'signin',provider:'claude',free_gb:40,tools:[{id:'Swarm engine',ready:true,for_yoke:true,kept},{id:'Session host',ready:true}],detail:'Sign in'});click(view,'Check this Mac');await flush();
 const rows=[...view.querySelectorAll('.worker-tools li')];
 expect(rows.map(r=>r.textContent)).toEqual([`ReadySwarm engine · installed for Yoke · ${kept}`,'ReadySession host']);
});
it('keeps the line above the sign-in step still while it checks in the background',async()=>{
 const view=await form();
 app.call.mockResolvedValueOnce({phase:'signin',free_gb:40,tools:[],detail:'Sign in',provider:'codex'});click(view,'Check this Mac');await flush();
 app.call.mockResolvedValueOnce({phase:'signin',free_gb:40,tools:[],detail:'Sign in',code:'FAKE-CODE',url:'https://auth.openai.com/codex/device',provider:'codex'});app.call.mockResolvedValueOnce(undefined);
 const poll=polls();
 try {
  click(view,'Sign in to Codex for fake-worker.local');await flush();
  let answer!:(v:unknown)=>void;app.call.mockReturnValueOnce(new Promise(r=>answer=r));
  await poll.next();
  expect(app.call.mock.calls.at(-1)?.[1].action).toBe('status');
  expect(view.querySelector('.worker-error')!.textContent).toBe('');
  const before=poll.count();
  answer({phase:'signin',free_gb:40,tools:[],detail:'Sign in',code:'FAKE-CODE',url:'https://auth.openai.com/codex/device',provider:'codex'});await flush();
  // Still waiting: the line stays empty and the next check is on its way.
  expect(view.querySelector('.worker-error')!.textContent).toBe('');expect(poll.count()).toBe(before+1);
 } finally {poll.stop();}
});
describe('once agents run there',()=>{
 const running={phase:'running',free_gb:40,tools:[],detail:'Workers running',project:'mac-1'};
 async function started(check:object,add?:(project:string,part:'providers'|'existing')=>Promise<string|null>){
  const {workerSetup}=await import('./workerSetup');const view=workerSetup(add);document.body.append(view);
  const inputs=view.querySelectorAll('input');['fake-worker.local','/Users/fake/project','Worker'].forEach((v,i)=>inputs[i].value=v);
  app.call.mockResolvedValueOnce(check);click(view,'Check this Mac');await flush();return view;}
 it('offers AI providers and existing agents for that Mac, each opening its own part',async()=>{
  const add=vi.fn(async()=>null as string|null);const view=await started(running,add);
  expect(view.querySelector('.worker-more h4')!.textContent).toBe('Add more agents on fake-worker.local');
  click(view,'Connect AI providers');await flush();click(view,'Connect existing agents');await flush();
  expect(add.mock.calls).toEqual([['mac-1','providers'],['mac-1','existing']]);
  expect(view.querySelector('[role="alert"]')?.textContent??'').toBe('');
 });
 it('says why when the step could not open',async()=>{
  const view=await started(running,async()=>'Not listed.');click(view,'Connect AI providers');await flush();expect(view.textContent).toContain('Not listed.');
 });
 it('offers neither before agents run, nor without a Mac to add them to',async()=>{
  const add=vi.fn(async()=>null);
  expect(buttons(await started({...running,phase:'ready'},add))).not.toContain('Connect AI providers');
  expect(buttons(await started({...running,project:undefined},add))).not.toContain('Connect AI providers');
 });
 });
it("lists a missing Yoke app as needed only while setup would install it, and never in the agents' way",async()=>{
 const view=await form();const tools=[{id:'Codex',ready:true},{id:'Yoke app',ready:false}];
 const rows=()=>[...view.querySelectorAll('.worker-tools li')].map(li=>li.textContent);
 app.call.mockResolvedValueOnce({phase:'missing',free_gb:40,tools,detail:'x'});click(view,'Check this Mac');await flush();
 expect(rows()).toEqual(['ReadyCodex','NeededYoke app']);
 app.call.mockResolvedValueOnce({phase:'signin',free_gb:40,tools,detail:'x'});click(view,'Set up this Mac');await flush();
 expect(rows()).toEqual(['ReadyCodex',"OptionalYoke app · not installed; get it from yoke.is on that Mac if you want it there"]);
 expect(buttons(view)).toContain('Sign in to Codex for fake-worker.local');
});
