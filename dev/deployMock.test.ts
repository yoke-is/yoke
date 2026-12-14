// @vitest-environment happy-dom
import { expect,it } from "vitest";
import { deployMock,HOOLI_PRS,sampleTargets,STATIONS } from "./deployMock";
it("renders five subway stations with a review pile-up and status-coded PR dots",()=>{
 const view=deployMock();
 expect([...view.querySelectorAll('.deploy-station strong')].map(e=>e.textContent)).toEqual(STATIONS);
 expect(view.querySelectorAll('.deploy-dot').length).toBe(HOOLI_PRS.length);
 expect(view.textContent).toContain('3 at review');
 expect(view.textContent).toContain('Knightwatch verdict');
 expect(view.querySelector('[data-pr="127"]')?.classList.contains('person')).toBe(true);
 expect(view.querySelector('.deploy-hover')?.textContent).toContain('task-52');
});
it("clicking a PR opens its panel and closing returns focus to that dot",()=>{
 const view=deployMock();document.body.append(view);
 try {
  view.querySelector<HTMLButtonElement>('[data-pr="124"]')!.click();
  const panel=view.querySelector('.deploy-panel')!;
  expect(panel.getAttribute('aria-label')).toBe('PR #124 details');
  expect(panel.textContent).toContain('task-45');
  expect(panel.querySelector('[data-answer="app"]')?.textContent).toContain('Not yet');
  expect(panel.querySelector('[data-answer="site"]')?.textContent).toContain('Live');
  expect(document.activeElement).toBe(panel.querySelector('h3'));
  panel.querySelector<HTMLButtonElement>('.deploy-close')!.click();
  expect(view.querySelector('.deploy-panel')).toBeNull();
  expect(document.activeElement).toBe(view.querySelector('[data-pr="124"]'));
 }finally{view.remove();}
});
it("target adapters answer per commit and a simulated app release does not imply user updates",()=>{
 expect(sampleTargets().map(a=>a.isCommitLive('f04ba21'))).toEqual([false,true,true]);
 expect(sampleTargets().map(a=>a.isCommitLive('unseen'))).toEqual([null,null,null]);
 for(const r of HOOLI_PRS.filter(r=>r.station==='Live'))expect(sampleTargets().every(a=>a.isCommitLive(r.commit)===true)).toBe(true);
 expect(sampleTargets(true).every(a=>a.isCommitLive('f04ba21')===true)).toBe(true);
 const view=deployMock();view.querySelector<HTMLButtonElement>('.deploy-release')!.click();
 expect(view.textContent).toContain('0 / 920 users updated');
 expect(view.querySelector('[data-target="app"]')?.textContent).toContain('PR #124: live');
 expect(view.querySelector('.deploy-release')).toBeNull();
 expect(view.querySelector('[data-pr="124"]')?.getAttribute('aria-label')).toContain('Live');
 expect(sampleTargets().find(a=>a.id==='app')?.isCommitLive('f04ba21')).toBe(false);
});
it("advances the moving sample without modifying shared fixtures",()=>{
 const view=deployMock();view.querySelector<HTMLButtonElement>('.deploy-advance')!.click();
 expect(view.querySelector('[data-pr="126"]')?.getAttribute('aria-label')).toContain('Merged');
 expect(HOOLI_PRS.find(r=>r.pr===126)?.station).toBe('Checks');
});
it("keeps keyboard focus after release and sample advancement",()=>{
 const view=deployMock();document.body.append(view);
 try{
  const release=view.querySelector<HTMLButtonElement>('.deploy-release')!;release.focus();release.click();
  expect(document.activeElement).toBe(view.querySelector('[data-pr="124"]'));
  const advance=view.querySelector<HTMLButtonElement>('.deploy-advance')!;advance.focus();advance.click();
  expect(document.activeElement).toBe(view.querySelector('.deploy-advance'));
 }finally{view.remove();}
});
it("keeps the subway map before a Knightwatch detail table and uses numeric task ids",()=>{
 const view=deployMock();
 expect(view.textContent).not.toContain('task-srch-');
 expect(view.textContent).toContain('task-45');
 const map=view.querySelector('.deploy-workspace')!;
 const table=view.querySelector('.deploy-table')!;
 expect(table).not.toBeNull();
 expect(map.compareDocumentPosition(table)&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
 expect([...table.querySelectorAll('th')].map(e=>e.textContent)).toContain('Knightwatch');
 expect(view.textContent?.toLowerCase()).not.toContain('roborev');
});
it("counts every merged commit without confirmed live targets and preserves unknown after release",()=>{
 const view=deployMock();
 expect(view.querySelector('.deploy-banner strong')?.textContent).toBe('1 merged but not live');
 view.querySelector<HTMLButtonElement>('.deploy-advance')!.click();
 expect(view.querySelector('.deploy-banner strong')?.textContent).toBe('2 merged but not live');
 view.querySelector<HTMLButtonElement>('.deploy-release')!.click();
 expect(view.querySelector('.deploy-banner strong')?.textContent).toBe('1 merged but not live');
 expect(view.querySelector<HTMLButtonElement>('.deploy-release')!.disabled).toBe(true);
 expect(view.querySelector('[data-detail-row="126"]')?.textContent).toContain('Unknown');
});

it("table PR details use the same panel and restore focus to the table row control",()=>{
 const view=deployMock();document.body.append(view);
 try{
  view.querySelector<HTMLButtonElement>('[data-detail-pr="124"]')!.click();
  expect(view.querySelector('.deploy-panel')?.textContent).toContain('task-45');
  view.querySelector<HTMLButtonElement>('.deploy-close')!.click();
  expect(document.activeElement).toBe(view.querySelector('[data-detail-pr="124"]'));
 }finally{view.remove();}
});
it("explains the unavailable Release action in visible text",()=>{
 const view=deployMock();
 view.querySelector<HTMLButtonElement>('.deploy-advance')!.click();
 expect(view.querySelector<HTMLButtonElement>('.deploy-release')!.disabled).toBe(false);
 view.querySelector<HTMLButtonElement>('.deploy-release')!.click();
 const reason=view.querySelector('.deploy-release-reason');
 expect(reason?.textContent).toContain('Release is unavailable');
 expect(reason?.textContent).toContain('table below');
 expect(view.querySelector('.deploy-release')?.getAttribute('aria-describedby')).toBe(reason?.id);
});
