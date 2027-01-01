// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
vi.mock("./app", () => ({ call: vi.fn(), render: vi.fn(), state: { projects: [] } }));
import { closeSettings, settingsView } from "./settings";
afterEach(() => { closeSettings(); document.body.replaceChildren(); });
function fixture(over: Record<string, unknown> = {}) {
 let saved: Record<string, unknown> = { low:"Copy", medium:"Features", high:"Data", very_high:"Unrecoverable loss", ask_before_merging_at:"medium", ...over };
 const impl=async(cmd:string,args?:Record<string,unknown>)=>{
  if(cmd==='get_settings')return {bots:{aliases:{}},tools:{},guidelines:'',instructions:'',risk_levels:{...saved}};
  if(cmd==='set_risk_levels')saved={...args!.definitions as Record<string,unknown>};
  if(cmd==='accounts_list')return [];
  return null;
 };
 const call=vi.fn(impl);
 const open=()=>{const el=settingsView(call as never);document.body.append(el);return el};
 return {call,impl,open,saved:()=>saved};
}
it("puts a middle-default autonomy slider first and absorbs the merge control", async()=>{
 const f=fixture(),el=f.open();
 await vi.waitFor(()=>expect(el.querySelector<HTMLInputElement>('input[aria-label="How autonomous should Yoke be?"]')).not.toBeNull());
 const slider=el.querySelector<HTMLInputElement>('input[type="range"]')!;
 expect(el.querySelector('section h2')?.textContent).toBe('Autonomy');
 expect([slider.min,slider.max,slider.value]).toEqual(['0','4','2']);
 expect(el.querySelector('.autonomy-title')?.textContent).toBe('Teammate');
 expect(el.querySelectorAll('select[aria-label="Ask before merging at"]')).toHaveLength(1);
 expect(el.querySelector('select[aria-label="Ask before merging at"]')?.closest('section')?.querySelector('h2')?.textContent).toBe('Autonomy');
});
it("saves YOLO with deployment override, shows YOLO-ish and restores it on reload",async()=>{
 const f=fixture(),el=f.open();
 await vi.waitFor(()=>expect(el.querySelector('input[aria-label="How autonomous should Yoke be?"]')).not.toBeNull());
 const slider=el.querySelector<HTMLInputElement>('input[aria-label="How autonomous should Yoke be?"]')!;
 slider.value='4';slider.dispatchEvent(new Event('input'));
 const deploy=el.querySelector<HTMLInputElement>('input[aria-label="Automatic deploys"]')!;
 expect(deploy.checked).toBe(true);deploy.checked=false;deploy.dispatchEvent(new Event('change'));
 expect(el.querySelector('.autonomy-title')?.textContent).toBe('YOLO-ish');
 expect(el.querySelector('.autonomy-overrides')?.textContent).toContain('Automatic deploys: off');
 expect(el.querySelector('.autonomy .help')?.textContent).toContain('YOLO defaults:');
 el.querySelector<HTMLButtonElement>('.save-autonomy')!.click();
 await vi.waitFor(()=>expect(f.saved().autonomy).toBe('yolo'));
 expect(f.saved().ask_before_merging_at).toBe('very-high');expect(f.saved().automatic_deploys).toBe(false);
 closeSettings();el.remove();const fresh=f.open();
 await vi.waitFor(()=>expect(fresh.querySelector('.autonomy-title')?.textContent).toBe('YOLO-ish'));
 expect(fresh.querySelector<HTMLInputElement>('input[aria-label="Automatic deploys"]')!.checked).toBe(false);
 expect(fresh.querySelector<HTMLInputElement>('input[aria-label="How autonomous should Yoke be?"]')!.style.getPropertyValue('--at')).toBe('1');
});
it("lets Admins' requests merge only at YOLO, on by default there, and keeps it off once turned off",async()=>{
 const f=fixture(),el=f.open();
 await vi.waitFor(()=>expect(el.querySelector('.autonomy-title')?.textContent).toBe('Teammate'));
 const box=(root:HTMLElement)=>root.querySelector<HTMLInputElement>('input[aria-label="Merge what Admins ask for without asking me"]')!;
 const slider=el.querySelector<HTMLInputElement>('input[aria-label="How autonomous should Yoke be?"]')!;
 const save=async(n:number)=>{const before=f.call.mock.calls.filter(c=>c[0]==='set_risk_levels').length;el.querySelector<HTMLButtonElement>('.save-autonomy')!.click();await vi.waitFor(()=>expect(f.call.mock.calls.filter(c=>c[0]==='set_risk_levels').length).toBe(before+1));await vi.waitFor(()=>expect(slider.disabled).toBe(false));expect(slider.value).toBe(String(n))};
 expect([box(el).checked,box(el).disabled]).toEqual([false,true]);
 slider.value='4';slider.dispatchEvent(new Event('input'));
 expect([box(el).checked,box(el).disabled]).toEqual([true,false]);
 await save(4);
 expect(f.saved().owner_merges).toBeNull();
 expect(el.querySelector('.autonomy-title')?.textContent).toBe('YOLO');
 box(el).checked=false;box(el).dispatchEvent(new Event('change'));
 expect(el.querySelector('.autonomy-overrides')?.textContent).toContain('Merges Admins ask for: wait for you');
 await save(4);
 expect(f.saved().owner_merges).toBe(false);
 closeSettings();el.remove();const fresh=f.open();
 await vi.waitFor(()=>expect(fresh.querySelector('.autonomy-title')?.textContent).toBe('YOLO-ish'));
 expect([box(fresh).checked,box(fresh).disabled]).toEqual([false,false]);
});
it("shows the level's own answer to who can task my agents until it's changed, at any level, and saves only a change",async()=>{
 const f=fixture({autonomy:'teammate'}),el=f.open();
 await vi.waitFor(()=>expect(el.querySelector('.autonomy-title')?.textContent).toBe('Teammate'));
 const box=(root:HTMLElement)=>root.querySelector<HTMLInputElement>('input[aria-label="Let people task my own agents without asking me"]')!;
 const slider=el.querySelector<HTMLInputElement>('input[aria-label="How autonomous should Yoke be?"]')!;
 const save=async()=>{const n=f.call.mock.calls.filter(c=>c[0]==='set_risk_levels').length;el.querySelector<HTMLButtonElement>('.save-autonomy')!.click();await vi.waitFor(()=>expect(f.call.mock.calls.filter(c=>c[0]==='set_risk_levels').length).toBe(n+1));await vi.waitFor(()=>expect(slider.disabled).toBe(false))};
 const set=(on:boolean)=>{box(el).checked=on;box(el).dispatchEvent(new Event('change'))};
 const level=(n:number)=>{slider.value=String(n);slider.dispatchEvent(new Event('input'))};
 expect([box(el).checked,box(el).disabled]).toEqual([false,false]);
 // One person let through for one agent is let through whatever this says.
 expect(el.querySelector('#others-task-help')?.textContent).toContain("Off, each message waits for your Approve, except from people you let through for one agent in its Autonomy");
 // Waking one asks nobody to confirm it.
 expect(el.querySelector('#others-task-help')?.textContent).not.toContain("Touch ID");
 expect(el.querySelector('#others-task-help')?.textContent).not.toContain("at once");
 await save();
 expect(f.saved().others_task).toBeNull();
 set(true);
 expect(el.querySelector('.autonomy-overrides')?.textContent).toBe('Messages to your own agents: start without your Approve');
 await save();
 expect(f.saved().others_task).toBe(true);
 level(4);
 expect(box(el).checked).toBe(true);
 await save();
 expect(f.saved().others_task).toBeNull();
 set(false);
 expect(el.querySelector('.autonomy-overrides')?.textContent).toBe('Messages to your own agents: wait for you');
 await save();
 expect(f.saved().others_task).toBe(false);
 closeSettings();el.remove();const fresh=f.open();
 await vi.waitFor(()=>expect(fresh.querySelector('.autonomy-title')?.textContent).toBe('YOLO-ish'));
 expect(box(fresh).checked).toBe(false);
});
it("preserves a legacy Very high threshold without silently enabling deploys",async()=>{
 const f=fixture({ask_before_merging_at:'very-high'}),el=f.open();
 await vi.waitFor(()=>expect(el.querySelector('.autonomy-title')?.textContent).toBe('YOLO-ish'));
 expect(el.querySelector<HTMLSelectElement>('select[aria-label="Ask before merging at"]')!.value).toBe('very-high');
 expect(el.querySelector<HTMLInputElement>('input[aria-label="Automatic deploys"]')!.checked).toBe(false);
});
it("keeps the chosen profile and overrides after a failed save and permits retry",async()=>{
 const f=fixture(),el=f.open();
 await vi.waitFor(()=>expect(el.querySelector('input[aria-label="How autonomous should Yoke be?"]')).not.toBeNull());
 const slider=el.querySelector<HTMLInputElement>('input[aria-label="How autonomous should Yoke be?"]')!;
 slider.value='4';slider.dispatchEvent(new Event('input'));
 const base=f.impl;let fail=true;
 f.call.mockImplementation(async(cmd,args)=>{if(cmd==='set_risk_levels'&&fail){fail=false;throw {message:'Could not save policy.'}}return base(cmd,args)});
 el.querySelector<HTMLButtonElement>('.save-autonomy')!.click();
 await vi.waitFor(()=>expect(el.textContent).toContain('Could not save policy.'));
 expect(slider.value).toBe('4');expect(el.querySelector<HTMLButtonElement>('.save-autonomy')!.disabled).toBe(false);
 el.querySelector<HTMLButtonElement>('.save-autonomy')!.click();
 await vi.waitFor(()=>expect(f.saved().autonomy).toBe('yolo'));
});
it("saving risk definitions preserves stored policy instead of applying an unsaved slider",async()=>{
 const f=fixture(),el=f.open();
 await vi.waitFor(()=>expect(el.querySelector('input[aria-label="How autonomous should Yoke be?"]')).not.toBeNull());
 const slider=el.querySelector<HTMLInputElement>('input[aria-label="How autonomous should Yoke be?"]')!;
 slider.value='4';slider.dispatchEvent(new Event('input'));
 el.querySelector<HTMLTextAreaElement>('textarea[name="risk-low"]')!.value='Edited copy definition';
 el.querySelector<HTMLButtonElement>('.save-risk-levels')!.click();
 await vi.waitFor(()=>expect(f.saved().low).toBe('Edited copy definition'));
 expect(f.saved().ask_before_merging_at).toBe('medium');expect(f.saved().autonomy).toBeUndefined();
 expect(slider.value).toBe('4');
});
it("links to the page on who answers for agents and what YOLO means, and says so when it can't open it",async()=>{
 const f=fixture(),el=f.open();
 await vi.waitFor(()=>expect(el.querySelector('input[aria-label="How autonomous should Yoke be?"]')).not.toBeNull());
 const section=el.querySelector('section.autonomy')!;
 expect(section.textContent).toContain('YOLO stays off until you save it');
 expect(section.textContent).toContain("At YOLO, when Codex asks whether to trust hooks (commands it then runs outside its sandbox), the project's lead says yes to every hook waiting in that Codex login, your own and your plugins' too, unless Ask before other actions at is High or lower");
 const link=[...section.querySelectorAll<HTMLButtonElement>('button')].find(b=>b.textContent==='Who answers for your agents')!;
 expect(link).toBeDefined();
 link.click();
 expect(f.call).toHaveBeenCalledWith('open_url',{url:'https://yoke.is/docs/agents#accountability'});
 f.call.mockImplementation(async(cmd:string,args?:Record<string,unknown>)=>{if(cmd==='open_url')throw new Error('no browser');return f.impl(cmd,args);});
 link.click();
 await vi.waitFor(()=>expect(section.textContent).toContain("Couldn't open it: yoke.is/docs/agents#accountability"));
});
