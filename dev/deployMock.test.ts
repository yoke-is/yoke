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
 expect(view.querySelector('.deploy-hover')?.textContent).toContain('task-srch-52');
});
it("clicking a PR opens its panel and closing returns focus to that dot",()=>{
 const view=deployMock();document.body.append(view);
 try {
  view.querySelector<HTMLButtonElement>('[data-pr="124"]')!.click();
  const panel=view.querySelector('.deploy-panel')!;
  expect(panel.getAttribute('aria-label')).toBe('PR #124 details');
  expect(panel.textContent).toContain('task-srch-45');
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
