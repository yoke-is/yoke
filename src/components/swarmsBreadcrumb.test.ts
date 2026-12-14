// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
const app=vi.hoisted(()=>({call:vi.fn(),render:vi.fn(),selectedProject:()=>null,setMode:vi.fn(),setView:vi.fn(),state:{mode:{kind:'kitchens'}}}));
vi.mock('../app',()=>app);
vi.mock('./dialogs',()=>({openDialog:vi.fn()}));
vi.mock('./availability',()=>({availabilityControl:()=>{const el=document.createElement('div');el.className='availability';return el;}}));
vi.mock('../stop',()=>({stopButton:()=>{const button=document.createElement('button');button.setAttribute('aria-label','Stop');return button;}}));
const {toolbar}=await import('./toolbar');
it('shows the Swarms breadcrumb without a selected project and returns to the previous view',()=>{
 const header=toolbar();
 const nav=header.querySelector('nav[aria-label="Breadcrumb"]')!;
 expect(nav.textContent).toBe('Yoke › Swarms');
 expect(header.querySelector('[aria-label="Stop"]')).not.toBeNull();
 expect(header.querySelector('.availability')).not.toBeNull();
 expect(nav.querySelector('[aria-current="page"]')?.textContent).toBe('Swarms');
 nav.querySelector<HTMLButtonElement>('button')!.click();
 expect(app.setMode).toHaveBeenCalledWith({kind:'view'});
});
