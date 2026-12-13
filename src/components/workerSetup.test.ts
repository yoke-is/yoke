// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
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
