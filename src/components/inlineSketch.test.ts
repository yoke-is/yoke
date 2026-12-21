// @vitest-environment happy-dom
import { stopped } from "../stopSignal";
import { afterEach, expect, it, vi } from "vitest";
import { openInlineSketch, inlineSketch, dropSketches, hasSketchDrafts, type SketchDraft, type SketchIO } from "./inlineSketch";
import type { CanvasScene } from "../canvas/adapter";
const scene=(id:string)=>JSON.stringify({type:"excalidraw",elements:[{id}],files:{}});
const flush=async()=>{for(let i=0;i<15;i++)await Promise.resolve();};
function rig(saved:SketchDraft|null=null){
 let current=saved?.scene??scene("first");let change:((scene:CanvasScene)=>void)=()=>{};
 const destroy=vi.fn();const mount=vi.fn((_host:HTMLElement,initial:string|null,onChange:(scene:CanvasScene)=>void)=>{change=onChange;current=initial??current;return{destroy,toScene:()=>current,toPng:async()=>new Blob([current])};});
 const io:SketchIO={load:vi.fn(async()=>saved),save:vi.fn(async()=>{}),attach:vi.fn(async()=>{}),snapshot:vi.fn(),adapter:async()=>({mount,preview:vi.fn(async text=>new Blob([text]))}),changed:vi.fn(),running:()=>true};
 const open=async()=>{openInlineSketch("p1",io);await flush();const root=inlineSketch("p1")!;document.body.replaceChildren(root);return root;};
 return{io,open,mount,destroy,edit:(id:string)=>{current=scene(id);change({text:current,empty:false});}};
}
afterEach(()=>{dropSketches(new Set());document.body.replaceChildren();document.querySelectorAll("dialog").forEach(d=>d.remove());vi.useRealTimers();});
const button=(root:HTMLElement,text:string)=>[...root.querySelectorAll<HTMLButtonElement>("button")].find(b=>b.textContent===text)!;
const field=(root:HTMLElement,label:string)=>root.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
it("reopens a disk draft and preserves its editor, name and note when hidden",async()=>{
 const r=rig({scene:scene("saved"),note:"Move the heading",name:"Wider header"});const root=await r.open();
 expect(r.mount.mock.calls[0][1]).toBe(scene("saved"));expect(field(root,"Sketch note").value).toBe("Move the heading");
 expect(field(root,"Sketch name").value).toBe("Wider header");
 button(root,"Save as draft").click();
 expect(inlineSketch("p1")).toBeNull();await r.open();expect(r.mount).toHaveBeenCalledTimes(1);expect(hasSketchDrafts()).toBe(true);
});
it("exports one frozen revision and retains edits made while it attaches",async()=>{
 const r=rig();let finish:(png:Blob)=>void=()=>{};const exportScene=vi.fn((_scene:string)=>new Promise<Blob>(resolve=>{finish=resolve;}));
 r.io.adapter=async()=>({mount:r.mount,preview:exportScene});const root=await r.open();r.edit("first");
 root.querySelector<HTMLButtonElement>(".primary")!.click();await flush();r.edit("later");finish(new Blob(["picture of first"]));await flush();
 expect(exportScene).toHaveBeenCalledWith(scene("first"));expect(r.io.attach).toHaveBeenCalledWith({scene:scene("first"),note:"",name:""},expect.any(Blob));
 expect(inlineSketch("p1")).toBe(root);expect(root.textContent).toContain("later edits remain a draft");expect(vi.mocked(r.io.save).mock.calls.some(([draft])=>draft===null)).toBe(false);
});
it("hands over a snapshot of the drawing as it was pressed, once there is one, and stays open",async()=>{
 const r=rig();const exportScene=vi.fn(async(_scene:string)=>new Blob(["picture"]));
 r.io.adapter=async()=>({mount:r.mount,preview:exportScene});const root=await r.open();
 const snapshot=root.querySelector<HTMLButtonElement>(".sketch-snapshot")!;
 expect(snapshot.title).toBe("Add snapshot to library");expect(snapshot.disabled).toBe(true);
 r.edit("first");expect(snapshot.disabled).toBe(false);snapshot.click();r.edit("later");
 const [draft,png]=vi.mocked(r.io.snapshot).mock.calls[0];expect(draft).toEqual({scene:scene("first"),note:"",name:""});
 await png();expect(exportScene).toHaveBeenCalledWith(scene("first"));
 expect(inlineSketch("p1")).toBe(root);expect(r.io.attach).not.toHaveBeenCalled();expect(vi.mocked(r.io.save).mock.calls.some(([saved])=>saved===null)).toBe(false);
});
it("does not attach after Stop wins during raster export",async()=>{
 const r=rig();let running=true;let finish:(png:Blob)=>void=()=>{};r.io.running=()=>running;r.io.adapter=async()=>({mount:r.mount,preview:()=>new Promise(resolve=>{finish=resolve;})});
 const root=await r.open();r.edit("first");root.querySelector<HTMLButtonElement>(".primary")!.click();await flush();running=false;stopped();finish(new Blob(["picture"]));await flush();
 expect(r.io.attach).not.toHaveBeenCalled();expect(inlineSketch("p1")).toBe(root);expect(root.textContent).toContain("Stopped. Resume before attaching.");
});
it("retries clearing a saved draft without staging an already attached revision twice",async()=>{
 const r=rig();let failed=false;r.io.save=vi.fn(async draft=>{if(draft===null&&!failed){failed=true;throw Error("disk busy");}});
 const root=await r.open();r.edit("first");root.querySelector<HTMLButtonElement>(".primary")!.click();await flush();expect(root.textContent).toContain("Sketch attached");
 root.querySelector<HTMLButtonElement>(".primary")!.click();await flush();expect(r.io.attach).toHaveBeenCalledTimes(1);expect(inlineSketch("p1")).toBeNull();expect(r.destroy).toHaveBeenCalled();
});
it("serializes draft writes so an older response cannot overwrite newer strokes",async()=>{
 vi.useFakeTimers();const r=rig();const writes:{draft:SketchDraft|null,finish:()=>void}[]=[];let disk:SketchDraft|null=null;
 r.io.save=vi.fn(draft=>new Promise<void>(resolve=>writes.push({draft,finish:()=>{disk=draft;resolve();}})));
 await r.open();r.edit("first");await vi.advanceTimersByTimeAsync(200);r.edit("latest");await vi.advanceTimersByTimeAsync(200);
 expect(writes).toHaveLength(1);writes[0].finish();await flush();expect(writes).toHaveLength(2);writes[1].finish();await flush();expect(disk).toEqual({scene:scene("latest"),note:"",name:""});
});

it("acknowledges a staged sketch when Stop wins before draft cleanup",async()=>{
 const r=rig();let running=true;r.io.running=()=>running;
 r.io.attach=vi.fn(async()=>{running=false;stopped();});const root=await r.open();r.edit("first");
 root.querySelector<HTMLButtonElement>(".primary")!.click();await flush();
 expect(r.io.attach).toHaveBeenCalledTimes(1);expect(root.textContent).toContain("Sketch attached");expect(root.textContent).toContain("Stopped");
 running=true;root.querySelector<HTMLButtonElement>(".primary")!.click();await flush();expect(r.io.attach).toHaveBeenCalledTimes(1);
});

it("shows Sketch a change until named, and Save as draft asks for a name before it keeps the draft",async()=>{
 const r=rig();const root=await r.open();r.edit("first");const name=field(root,"Sketch name");
 expect(name.value).toBe("");expect(name.placeholder).toBe("Sketch a change");
 button(root,"Save as draft").click();
 expect(inlineSketch("p1")).toBe(root);expect(document.activeElement).toBe(name);
 expect(root.querySelector('[role="status"]')!.textContent).toBe("Name this sketch to save it as a draft.");
 expect(root.classList.contains("naming")).toBe(true);
 name.value="Wider header";name.dispatchEvent(new Event("input"));expect(root.classList.contains("naming")).toBe(false);
 name.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));await flush();
 expect(inlineSketch("p1")).toBeNull();
 expect(vi.mocked(r.io.save).mock.calls.at(-1)![0]).toEqual({scene:scene("first"),note:"",name:"Wider header"});
});
it("renames from the title: Enter only ends the rename unless Save as draft asked for the name",async()=>{
 const r=rig({scene:scene("saved"),note:"",name:"Old name"});const root=await r.open();const name=field(root,"Sketch name");
 name.focus();name.value="New name";name.dispatchEvent(new Event("input"));
 name.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));await flush();
 expect(inlineSketch("p1")).toBe(root);expect(document.activeElement).not.toBe(name);
 button(root,"Save as draft").click();await flush();
 expect(inlineSketch("p1")).toBeNull();
 expect(vi.mocked(r.io.save).mock.calls.at(-1)![0]).toEqual({scene:scene("saved"),note:"",name:"New name"});
});
it("attaches again under a name changed after attaching",async()=>{
 const r=rig();r.io.save=vi.fn(async draft=>{if(draft===null)throw Error("disk busy");});
 const root=await r.open();r.edit("first");button(root,"Attach sketch").click();await flush();
 expect(r.io.attach).toHaveBeenCalledTimes(1);
 const name=field(root,"Sketch name");name.value="Wider header";name.dispatchEvent(new Event("input"));
 button(root,"Attach sketch").click();await flush();
 expect(r.io.attach).toHaveBeenCalledTimes(2);expect(vi.mocked(r.io.attach).mock.calls[1][0]).toEqual({scene:scene("first"),note:"",name:"Wider header"});
});
it("hides without asking for a name while the canvas is still opening",async()=>{
 const r=rig();let release:()=>void=()=>{};r.io.load=vi.fn(()=>new Promise<SketchDraft|null>(resolve=>{release=()=>resolve(null);}));
 openInlineSketch("p1",r.io);await flush();const root=inlineSketch("p1")!;document.body.replaceChildren(root);
 button(root,"Save as draft").click();
 expect(inlineSketch("p1")).toBeNull();expect(root.classList.contains("naming")).toBe(false);release();await flush();
});
it("leaving the title after Save as draft asked for a name lets Enter only end a rename again",async()=>{
 const r=rig();const root=await r.open();r.edit("first");const name=field(root,"Sketch name");
 button(root,"Save as draft").click();expect(document.activeElement).toBe(name);name.blur();
 expect(root.querySelector('[role="status"]')!.textContent).toBe("");
 name.focus();name.value="Wider header";name.dispatchEvent(new Event("input"));name.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));await flush();
 expect(inlineSketch("p1")).toBe(root);
});
it("hides an untouched sketch on Save as draft without asking for a name",async()=>{
 const r=rig();const root=await r.open();
 button(root,"Save as draft").click();
 expect(inlineSketch("p1")).toBeNull();expect(root.classList.contains("naming")).toBe(false);
 expect(root.querySelector('[role="status"]')!.textContent).toBe("Keeping draft on this Mac…");await flush();
 expect(vi.mocked(r.io.save).mock.calls.at(-1)![0]).toEqual({scene:scene("first"),note:"",name:""});
});
it("asks for a name when the sketch has only a note",async()=>{
 const r=rig();const root=await r.open();const note=field(root,"Sketch note");note.value="Move the heading";note.dispatchEvent(new Event("input"));
 button(root,"Save as draft").click();
 expect(inlineSketch("p1")).toBe(root);expect(root.classList.contains("naming")).toBe(true);
});

const discardX=(root:HTMLElement)=>root.querySelector<HTMLButtonElement>('button.sketch-discard[aria-label="Discard sketch"]')!;
const dialogButton=(label:string)=>[...document.querySelectorAll<HTMLButtonElement>("dialog.confirm-dialog button")].find(b=>b.textContent===label)!;
it("closes an untouched sketch from the header X without asking, and deletes its draft",async()=>{
 const r=rig();const root=await r.open();discardX(root).click();await flush();
 expect(document.querySelector("dialog.confirm-dialog")).toBeNull();
 expect(inlineSketch("p1")).toBeNull();expect(r.destroy).toHaveBeenCalled();expect(vi.mocked(r.io.save).mock.calls.at(-1)).toEqual([null]);expect(hasSketchDrafts()).toBe(false);
});
it("asks once before discarding a drawing, and Cancel keeps it",async()=>{
 const r=rig();const root=await r.open();r.edit("stroke");discardX(root).click();
 expect(document.querySelector("dialog.confirm-dialog h2")!.textContent).toBe("Discard this sketch?");
 dialogButton("Cancel").click();await flush();
 expect(inlineSketch("p1")).toBe(root);expect(vi.mocked(r.io.save).mock.calls.some(([draft])=>draft===null)).toBe(false);
 discardX(root).click();dialogButton("Discard sketch").click();await flush();
 expect(inlineSketch("p1")).toBeNull();expect(vi.mocked(r.io.save).mock.calls.at(-1)).toEqual([null]);expect(hasSketchDrafts()).toBe(false);
});
it("asks before discarding a saved draft that failed to open",async()=>{
 const r=rig({scene:scene("saved"),note:""});r.io.load=vi.fn(async()=>{throw Error("unreadable");});const root=await r.open();
 expect(root.textContent).toContain("Couldn't open the saved sketch.");
 discardX(root).click();await flush();expect(document.querySelector("dialog.confirm-dialog")).not.toBeNull();
 expect(inlineSketch("p1")).toBe(root);expect(vi.mocked(r.io.save).mock.calls.some(([draft])=>draft===null)).toBe(false);
});
it("asks before discarding a sketch that holds only a note",async()=>{
 const r=rig({scene:JSON.stringify({type:"excalidraw",elements:[],files:{}}),note:"Make it bigger"});const root=await r.open();
 discardX(root).click();expect(document.querySelector("dialog.confirm-dialog")).not.toBeNull();
});
it("asks before discarding a sketch that holds only a name",async()=>{
 const r=rig({scene:JSON.stringify({type:"excalidraw",elements:[],files:{}}),note:"",name:"Wider header"});const root=await r.open();
 discardX(root).click();expect(document.querySelector("dialog.confirm-dialog")).not.toBeNull();
});
it("keeps the sketch open and says so when its saved draft can't be deleted",async()=>{
 const r=rig();r.io.save=vi.fn(async draft=>{if(draft===null)throw Error("disk busy");});const root=await r.open();r.edit("stroke");
 discardX(root).click();dialogButton("Discard sketch").click();await flush();
 expect(inlineSketch("p1")).toBe(root);expect(r.destroy).not.toHaveBeenCalled();
 expect(root.textContent).toContain("Couldn't delete this sketch's saved draft. It is still here; try again.");
});
it("starts no draft write while it discards, so a stroke then can't bring the draft back",async()=>{
 const r=rig();let finish:()=>void=()=>{};r.io.save=vi.fn(draft=>draft===null?new Promise<void>(resolve=>{finish=resolve;}):Promise.resolve());
 const root=await r.open();discardX(root).click();await flush();
 r.edit("late stroke");root.querySelector<HTMLInputElement>("input")!.dispatchEvent(new Event("input"));
 await new Promise(resolve=>setTimeout(resolve,250));
 expect(root.textContent).toContain("Discarding this sketch…");expect(vi.mocked(r.io.save).mock.calls).toEqual([[null]]);
 finish();await flush();
 expect(vi.mocked(r.io.save).mock.calls).toEqual([[null]]);expect(r.destroy).toHaveBeenCalled();expect(root.isConnected).toBe(false);
});
it("offers Attach again after a failed delete when the draft finished opening meanwhile",async()=>{
 let release:(d:SketchDraft|null)=>void=()=>{};let fail:()=>void=()=>{};const r=rig();
 r.io.load=vi.fn(()=>new Promise<SketchDraft|null>(resolve=>{release=resolve;}));
 r.io.save=vi.fn(draft=>draft===null?new Promise<void>((_resolve,reject)=>{fail=()=>reject(Error("disk busy"));}):Promise.resolve());
 openInlineSketch("p1",r.io);await flush();const root=inlineSketch("p1")!;document.body.replaceChildren(root);
 discardX(root).click();dialogButton("Discard sketch").click();await flush();
 release({scene:scene("saved"),note:""});await flush();
 const attach=root.querySelector<HTMLButtonElement>(".primary")!;const snapshot=root.querySelector<HTMLButtonElement>(".sketch-snapshot")!;
 expect(attach.disabled).toBe(true);expect(snapshot.disabled).toBe(true);expect(root.textContent).toContain("Discarding this sketch…");
 fail();await flush();
 expect(root.textContent).toContain("Couldn't delete this sketch's saved draft.");expect(attach.disabled).toBe(false);expect(snapshot.disabled).toBe(false);
});
it("offers no snapshot of a sketch while it is being discarded, and offers it again when the delete fails",async()=>{
 let fail:()=>void=()=>{};const r=rig();
 r.io.save=vi.fn(draft=>draft===null?new Promise<void>((_resolve,reject)=>{fail=()=>reject(Error("disk busy"));}):Promise.resolve());
 const root=await r.open();discardX(root).click();await flush();
 const snapshot=root.querySelector<HTMLButtonElement>(".sketch-snapshot")!;
 r.edit("during");expect(snapshot.disabled).toBe(true);snapshot.click();expect(r.io.snapshot).not.toHaveBeenCalled();
 fail();await flush();
 expect(snapshot.disabled).toBe(false);snapshot.click();expect(r.io.snapshot).toHaveBeenCalledTimes(1);
});
it("keeps a stroke made while a delete that then fails was under way",async()=>{
 let fail:()=>void=()=>{};const r=rig();
 r.io.save=vi.fn(draft=>draft===null?new Promise<void>((_resolve,reject)=>{fail=()=>reject(Error("disk busy"));}):Promise.resolve());
 const root=await r.open();discardX(root).click();await flush();
 r.edit("during");[...root.querySelectorAll<HTMLButtonElement>("button")].find(b=>b.textContent==="Save as draft")!.click();
 expect(inlineSketch("p1")).toBe(root);expect(vi.mocked(r.io.save).mock.calls).toEqual([[null]]);
 fail();await flush();
 expect(vi.mocked(r.io.save).mock.calls.at(-1)).toEqual([{scene:scene("during"),note:"",name:""}]);
 expect(root.textContent).toContain("Couldn't delete this sketch's saved draft.");
});
it("keeps an edit made just before the X when the delete then fails",async()=>{
 vi.useFakeTimers();const r=rig();r.io.save=vi.fn(async draft=>{if(draft===null)throw Error("disk busy");});
 const root=await r.open();r.edit("just before");discardX(root).click();dialogButton("Discard sketch").click();
 await vi.advanceTimersByTimeAsync(0);await flush();
 expect(vi.mocked(r.io.save).mock.calls).toEqual([[null],[{scene:scene("just before"),note:"",name:""}]]);
 expect(root.textContent).toContain("Couldn't delete this sketch's saved draft.");
});
