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

it("covers every heading in the current version's release document",()=>{
 const version=JSON.parse(readFileSync(join(process.cwd(),'package.json'),'utf8')).version;
 const source=readFileSync(join(process.cwd(),'docs/releases',`v${version}.md`),'utf8');
 const all=sections(source);expect(all.length).toBeGreaterThan(0);
 const sources=all.map(section=>{const image=section.querySelector<HTMLImageElement>('.section-banner img');expect(image,`Missing graphite artwork for ${section.querySelector('h3')?.textContent}`).not.toBeNull();return image!.getAttribute('src')});
 expect(new Set(sources).size).toBe(all.length);
});
it("keeps the Memory thumbnail at the same fidelity as its section artwork",async()=>{
 const {demo}=await import('./whatsNewDemos');const thumbnail=demo('memory')!;expect(thumbnail.getAttribute('aria-label')).toContain('connected project memories');
 expect(thumbnail.querySelector('img')?.getAttribute('src')).toBe(sections()[0].querySelector('.section-banner img')?.getAttribute('src'));
});
