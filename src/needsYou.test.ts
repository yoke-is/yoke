// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { columnOf, unblockPlan } from "./boardLogic";
import { boardView, openBead, stopBoard } from "./board";
import { hostTask } from "./boardTestFixtures";
const task = (over = {}) => ({...hostTask,status:'in_progress',assignee:'eng1',labels:['needs-you'],...over});
afterEach(() => { stopBoard(); document.body.replaceChildren(); });
it("adding and removing needs-you moves between Blocked and the underlying lane", () => {
  const b=task(); const byId=new Map([[b.id,b]]);
  expect(columnOf(b,byId)).toBe('blocked');
  expect(columnOf({...b,labels:[]},byId)).toBe('in_progress');
  expect(unblockPlan({...b,labels:[]},byId,[])).toBeNull();
});
it("shows Needs you only in Blocked and explains the request in plain words", async () => {
  const b=task();
  const call=vi.fn(async (cmd:string) => cmd==='beads_list'?[b]:{bead:b,comments:[{author:'ops',text:'Unblock: Approve sharing org_id and kid with a capture.',created_at:null}]});
  const el=boardView({id:'needs',name:'Project',folder:'/work',kitchen:{host:'local',name:'test'}},call as never);
  document.body.append(el);
  await vi.waitFor(()=>expect(el.querySelector('[data-column="blocked"] [data-bead]')).not.toBeNull());
  await openBead(b.id);
  await vi.waitFor(()=>expect(el.querySelector('.unblock h3')?.textContent).toBe('Needs you'));
  expect(el.querySelector('.unblock')?.textContent).toContain('Ask the Concierge to explain these technical terms');
  expect(el.querySelector('.card-comment')?.textContent).toContain('org_id and kid with a capture');
  expect(el.querySelector('.needs-you-action .how')?.textContent).toContain('Approve sharing org_id');
  expect(el.querySelector('.approve')).not.toBeNull();
});

it("moving a human-blocked task into In progress clears the request and its panel", async () => {
  const b=task(); const writes: {kind:string;status?:string}[]=[];
  const call=vi.fn(async(cmd:string,args?:{write:{kind:string;status?:string}})=>{
    if(cmd==='beads_list') return [{...b,labels:[...b.labels]}];
    if(cmd==='bead_show')return {bead:{...b},comments:[]};
    const write=args!.write;writes.push(write);
    if(write.kind==='status'){b.status=write.status!;b.labels=[];}
    return 'Pat';
  });
  const el=boardView({id:'move-needs',name:'Project',folder:'/work',kitchen:{host:'local',name:'test'}},call as never);
  document.body.append(el);
  await vi.waitFor(()=>expect(el.querySelector('[data-column="blocked"] [data-bead]')).not.toBeNull());
  const card=el.querySelector<HTMLElement>('[data-bead]')!;
  const lane=el.querySelector<HTMLElement>('[data-column="in_progress"]')!;
  const pointer=(type:string,x:number)=>new PointerEvent(type,{bubbles:true,button:0,clientX:x,clientY:10});
  card.dispatchEvent(pointer('pointerdown',0));lane.dispatchEvent(pointer('pointermove',40));lane.dispatchEvent(pointer('pointerup',40));
  await vi.waitFor(()=>expect(writes).toContainEqual({kind:'status',status:'in_progress'}));
  await vi.waitFor(()=>expect(el.querySelector('[data-column="in_progress"] [data-bead]')).not.toBeNull());
  await openBead(b.id);
  await vi.waitFor(()=>expect(el.querySelector('.drawer .arci-rows')).not.toBeNull());
  expect(el.querySelector('.unblock')).toBeNull();
  expect(el.querySelector('.drawer .label-chip')).toBeNull();
});
