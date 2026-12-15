// @vitest-environment happy-dom
import {readFileSync} from "node:fs";
import {basename,join} from "node:path";
import {createHash} from "node:crypto";
import {afterEach,expect,it,vi} from "vitest";
import released from "../../dev/whatsNewReleaseFixture.json";
import {notesParts} from "../whatsNewLogic";
import {releaseNotes} from "./releaseNotes";
vi.mock("../app",()=>({call:vi.fn()}));
afterEach(()=>document.body.replaceChildren());
function sections(notes=released.notes){document.body.replaceChildren(...releaseNotes(notes));return [...document.querySelectorAll<HTMLElement>('.notes-section')]}
it("gives every published section different artwork instead of a shared fallback",()=>{
 const all=sections();expect(all.map(s=>s.querySelector('h3')?.textContent)).toEqual(notesParts(released.notes).map(p=>p.section).filter(Boolean));
 const artwork=all.map(s=>s.querySelector('.section-banner')!.innerHTML);
 expect(artwork.every(Boolean)).toBe(true);expect(new Set(artwork).size).toBe(all.length);
});
it("bundles a present, non-repeated graphite image for every current release section",()=>{
 const all=sections();const images=all.map(s=>s.querySelector<HTMLImageElement>('.section-banner img'));
 for(const [index,image] of images.entries()){expect(image).not.toBeNull();expect(image?.getAttribute('src')).toBeTruthy();expect(image?.loading).toBe(index===0?'eager':'lazy');expect(image?.alt).toBe('');}
 const hashes=images.map(img=>createHash('sha256').update(readFileSync(join(process.cwd(),'src/assets/whats-new/sections',basename(img!.getAttribute('src')!)))).digest('hex'));
 expect(new Set(hashes).size).toBe(all.length);
});

// A release's sections each need their own graphite artwork, except Fixes: small fixes need no
// picture, and its pencil banner is enough.
function coversRelease(source:string){
 const all=sections(source);expect(all.length).toBeGreaterThan(0);
 const pictured=all.filter(section=>section.dataset.section!=='fixes');
 for(const section of all.filter(s=>!pictured.includes(s)))expect(section.querySelector('.section-banner')?.innerHTML).toBeTruthy();
 const sources=pictured.map(section=>{const image=section.querySelector<HTMLImageElement>('.section-banner img');expect(image,`Missing graphite artwork for ${section.querySelector('h3')?.textContent}`).not.toBeNull();return image!.getAttribute('src')});
 expect(new Set(sources).size).toBe(pictured.length);
}
it("covers every heading in the current version's release document",()=>{
 const version=JSON.parse(readFileSync(join(process.cwd(),'package.json'),'utf8')).version;
 coversRelease(readFileSync(join(process.cwd(),'docs/releases',`v${version}.md`),'utf8'));
});
it("lets a release list small fixes under ### Fixes without graphite artwork",()=>{
 coversRelease("## What's new\n\n### Memory\n\n- Memory shows what it found.\n\n### Fixes\n\n- A dialog no longer closes twice.\n");
});
it("shows each section's picture once: the Memory bullet gets no thumbnail of its banner",()=>{
 const memory=sections()[0];expect(memory.querySelector('h3')?.textContent).toBe('Memory');
 expect(memory.querySelectorAll('img')).toHaveLength(1);
 expect(memory.querySelector('.demo-thumb')).toBeNull();
});
