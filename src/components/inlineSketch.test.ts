// @vitest-environment happy-dom
import { stopped } from "../stopSignal";
import { afterEach, expect, it, vi } from "vitest";
import { openInlineSketch, inlineSketch, keepInlineSketch, dropSketches, hasSketchDrafts, type SketchDraft, type SketchHistory, type SketchHistoryItem, type SketchIO } from "./inlineSketch";
import type { CanvasScene } from "../canvas/adapter";
import type { DmGroup } from "../sketchDm";
const scene=(id:string)=>JSON.stringify({type:"excalidraw",elements:[{id}],files:{}});
const flush=async()=>{for(let i=0;i<15;i++)await Promise.resolve();};
function rig(saved:SketchDraft|null=null){
 let current=saved?.scene??scene("first");let change:((scene:CanvasScene)=>void)=()=>{};
 const destroy=vi.fn();const mount=vi.fn((_host:HTMLElement,initial:string|null,onChange:(scene:CanvasScene)=>void)=>{change=onChange;current=initial??current;return{destroy,toScene:()=>current,toPng:async()=>new Blob([current])};});
 const io:SketchIO={load:vi.fn(async()=>saved),save:vi.fn(async()=>{}),attach:vi.fn(async()=>{}),snapshot:vi.fn(),adapter:async()=>({mount,preview:vi.fn(async text=>new Blob([text]))}),changed:vi.fn(),running:()=>true};
 const openFull=async()=>{openInlineSketch("p1",io);await flush();const root=inlineSketch("p1")!;document.body.replaceChildren(root);return root;};
 /** Opened, then put back above the message box. */
 const open=async()=>{const root=await openFull();root.querySelector<HTMLButtonElement>(".sketch-expand")!.click();return root;};
 return{io,open,openFull,mount,destroy,edit:(id:string)=>{current=scene(id);change({text:current,empty:false});}};
}
// happy-dom draws nothing: what shows at any point, for the expanded sketch to ask. An open <dialog> is
// over everything.
let shown:Element|null=null;let asked:number[]=[];document.elementFromPoint=(x,y)=>{asked=[x,y];return shown??document.querySelector("dialog[open]");};
afterEach(()=>{shown=null;dropSketches(new Set());document.body.replaceChildren();document.querySelectorAll("dialog").forEach(d=>d.remove());vi.useRealTimers();});
const button=(root:HTMLElement,text:string)=>[...root.querySelectorAll<HTMLButtonElement>("button")].find(b=>b.textContent===text)!;
const press=(root:HTMLElement,text:string)=>button(root,text).click();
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
it("expands the same sketch over the window and collapses it back, drawing and note kept",async()=>{
 const r=rig({scene:scene("saved"),note:"Bigger logo"});const root=await r.open();
 const expander=()=>root.querySelector<HTMLButtonElement>(".sketch-expand")!;
 expect(expander().getAttribute("aria-label")).toBe("Expand sketch to the whole window");
 expander().click();
 expect(root.classList.contains("expanded")).toBe(true);expect(inlineSketch("p1")).toBe(root);
 expect(root.getAttribute("role")).toBe("dialog");expect(root.getAttribute("aria-modal")).toBe("true");
 expect(expander().getAttribute("aria-label")).toBe("Collapse sketch back above the message box");
 expander().click();
 expect(root.classList.contains("expanded")).toBe(false);expect(root.hasAttribute("role")).toBe(false);expect(root.hasAttribute("aria-modal")).toBe(false);
 expect(r.mount).toHaveBeenCalledTimes(1);expect(r.destroy).not.toHaveBeenCalled();expect(field(root,"Sketch note").value).toBe("Bigger logo");
});
it("Escape collapses an expanded sketch, except on the drawing, where the canvas keeps it",async()=>{
 const r=rig();const root=await r.open();const outside=vi.fn();window.addEventListener("keydown",outside);
 const note=field(root,"Sketch note");
 note.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));expect(outside).toHaveBeenCalledTimes(1);
 root.querySelector<HTMLButtonElement>(".sketch-expand")!.click();
 note.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true,isComposing:true}));expect(root.classList.contains("expanded")).toBe(true);
 root.querySelector(".inline-sketch-editor")!.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));
 expect(root.classList.contains("expanded")).toBe(true);
 field(root,"Sketch note").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));
 expect(root.classList.contains("expanded")).toBe(false);expect(outside).toHaveBeenCalledTimes(3);
 expect(document.activeElement).toBe(root.querySelector(".sketch-expand"));
 window.removeEventListener("keydown",outside);
});
it("while expanded, the snapshot button keeps its focus and hands over the drawing without collapsing it",async()=>{
 const r=rig();const exportScene=vi.fn(async(_scene:string)=>new Blob(["picture"]));
 r.io.adapter=async()=>({mount:r.mount,preview:exportScene});const root=await r.open();root.querySelector<HTMLButtonElement>(".sketch-expand")!.click();
 r.edit("first");const snapshot=root.querySelector<HTMLButtonElement>(".sketch-snapshot")!;
 // The focus trap's focusin listener runs on focus(), so a trap that pulled focus to the expander fails here.
 snapshot.focus();expect(document.activeElement).toBe(snapshot);snapshot.click();r.edit("later");expect(document.activeElement).toBe(snapshot);
 const [draft,png]=vi.mocked(r.io.snapshot).mock.calls[0];expect(draft).toEqual({scene:scene("first"),note:"",name:""});
 await png();expect(exportScene).toHaveBeenCalledWith(scene("first"));
 expect(root.classList.contains("expanded")).toBe(true);expect(root.getAttribute("aria-modal")).toBe("true");
});
it("opens over the whole window, a kept draft too, and takes the keyboard from the message box behind it",async()=>{
 const r=rig();const box=document.createElement("textarea");let root=await r.openFull();
 expect(root.classList.contains("expanded")).toBe(true);expect(root.getAttribute("aria-modal")).toBe("true");
 button(root,"Save as draft").click();
 expect(root.classList.contains("expanded")).toBe(false);
 root.remove();document.body.append(box);box.focus();
 r.io.changed=vi.fn();openInlineSketch("p1",r.io);root=inlineSketch("p1")!;document.body.append(root);
 expect(root.classList.contains("expanded")).toBe(true);
 await vi.waitFor(()=>expect(root.contains(document.activeElement)).toBe(true));
});
it("says which channel it is for, and nothing when nobody knows",async()=>{
 const r=rig();let place:string|null="#launch";r.io.place=()=>place;const root=await r.openFull();
 expect(root.querySelector("header .sketch-place")!.textContent).toBe("for #launch");
 // Renamed, then gone, while the sketch is open: the next draw says so.
 place="#ship";inlineSketch("p1");expect(root.querySelector(".sketch-place")!.textContent).toBe("for #ship");
 place=null;inlineSketch("p1");expect(root.querySelector(".sketch-place")!.textContent).toBe("");
});
it("hands the keyboard on when it closes, unless the person has moved it",async()=>{
 const r=rig();const box=document.createElement("textarea");r.io.closed=vi.fn(()=>box.focus());
 r.io.changed=vi.fn(()=>{if(!inlineSketch("p1"))document.querySelector(".inline-sketch")?.remove();});
 const keep=(root:HTMLElement)=>button(root,"Save as draft");
 let root=await r.openFull();document.body.append(box);r.edit("first");
 // Unnamed, it stays to ask for a name, and the keyboard with it.
 keep(root).click();expect(r.io.closed).not.toHaveBeenCalled();expect(document.activeElement).toBe(field(root,"Sketch name"));
 field(root,"Sketch name").value="Wider header";keep(root).click();expect(document.activeElement).toBe(box);
 box.blur();root=await r.openFull();document.body.append(box);root.querySelector<HTMLButtonElement>(".primary")!.click();await flush();
 expect(inlineSketch("p1")).toBeNull();expect(document.activeElement).toBe(box);
 box.blur();root=await r.openFull();document.body.append(box);discardX(root).click();await flush();
 expect(inlineSketch("p1")).toBeNull();expect(document.activeElement).toBe(box);
 root=await r.openFull();const other=document.createElement("input");document.body.append(other);root.querySelector<HTMLButtonElement>(".sketch-expand")!.click();other.focus();
 vi.mocked(r.io.closed).mockClear();keep(root).click();expect(r.io.closed).not.toHaveBeenCalled();expect(document.activeElement).toBe(other);
});
it("goes back to where it started once attached and closed, and not while later edits keep it open",async()=>{
 const r=rig();r.io.attached=vi.fn();let finish:(png:Blob)=>void=()=>{};
 r.io.adapter=async()=>({mount:r.mount,preview:()=>new Promise<Blob>(resolve=>{finish=resolve;})});
 const root=await r.openFull();r.edit("first");const attach=root.querySelector<HTMLButtonElement>(".primary")!;
 attach.click();await flush();r.edit("later");finish(new Blob(["picture"]));await flush();
 expect(r.io.attach).toHaveBeenCalledTimes(1);expect(r.io.attached).not.toHaveBeenCalled();expect(root.classList.contains("expanded")).toBe(true);
 // The attached copy's thumbnail is drawn next, then the later edits are attached.
 finish(new Blob(["thumb"]));await flush();attach.click();await flush();finish(new Blob(["picture"]));await flush();
 expect(r.io.attached).toHaveBeenCalledTimes(1);expect(inlineSketch("p1")).toBeNull();
});
it("expanding takes the focus and the caret out of the message box it covers, and leaves the note's focus alone",async()=>{
 const r=rig();const root=await r.open();const box=document.createElement("div");box.contentEditable="true";box.tabIndex=0;box.textContent="draft";document.body.append(box);
 const expander=root.querySelector<HTMLButtonElement>(".sketch-expand")!;
 // A click on a button doesn't focus it in WebKit, so the box still has the focus when expanding.
 box.focus();getSelection()!.selectAllChildren(box);expander.click();
 expect(document.activeElement).toBe(expander);expect(getSelection()!.rangeCount).toBe(0);
 expander.click();const note=field(root,"Sketch note");note.focus();expander.click();expect(document.activeElement).toBe(note);
 // Expanded by the keyboard, the expander has the focus already but the box can still have the caret.
 expander.click();expander.focus();getSelection()!.selectAllChildren(box);expander.click();expect(getSelection()!.rangeCount).toBe(0);
});
it("while expanded, focus that lands behind the sketch comes back to it; collapsed or destroyed, it doesn't",async()=>{
 const r=rig();const root=await r.open();const behind=document.createElement("button");document.body.append(behind);
 const expander=root.querySelector<HTMLButtonElement>(".sketch-expand")!;
 behind.focus();expect(document.activeElement).toBe(behind);behind.blur();
 expander.click();behind.focus();expect(document.activeElement).toBe(expander);
 expander.click();behind.focus();expect(document.activeElement).toBe(behind);behind.blur();
 // An overlay keeps the focus when it is what shows there, not when the sketch covers it too.
 const overlay=document.createElement("div");const cancel=document.createElement("button");overlay.append(cancel);document.body.append(overlay);
 expander.click();shown=root;cancel.focus();expect(document.activeElement).toBe(expander);
 shown=overlay;cancel.focus();expect(document.activeElement).toBe(cancel);cancel.blur();
 // Asked at the control's middle, or at the nearest edge when it is off the window (1024 by 768 here).
 const at=(...r:[number,number,number,number])=>{cancel.getBoundingClientRect=()=>new DOMRect(...r);cancel.focus();cancel.blur();return asked;};
 expect(at(100,200,40,20)).toEqual([120,210]);expect(at(2000,-500,40,20)).toEqual([1023,0]);expect(at(-90,900,40,20)).toEqual([0,767]);shown=null;
 dropSketches(new Set());behind.focus();expect(document.activeElement).toBe(behind);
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
 const root=await r.open();r.edit("first");button(root,"Send to chat").click();await flush();
 expect(r.io.attach).toHaveBeenCalledTimes(1);
 const name=field(root,"Sketch name");name.value="Wider header";name.dispatchEvent(new Event("input"));
 button(root,"Send to chat").click();await flush();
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

function withHistory(r:ReturnType<typeof rig>,items:SketchHistoryItem[]=[]){
 const scenes=new Map<string,string>(items.map(i=>[i.id,scene(`kept-${i.id}`)]));let next=0;let gone:SketchHistoryItem[]=[];
 const history:SketchHistory={list:vi.fn(async()=>items.map(i=>({...i}))),scene:vi.fn(async(id:string)=>scenes.get(id)!),
  keep:vi.fn(async(keep,_thumb)=>{const id=(gone.some(g=>g.id===keep.id)?null:keep.id)??`new-${++next}`;scenes.set(id,keep.scene);items=[{id,name:keep.name,note:keep.note,kind:keep.kind,at:1,thumb:"data:image/png;base64,AA=="},...items.filter(i=>i.id!==id)];return{id};}),
  remove:vi.fn(async(id:string)=>{gone=[items.find(i=>i.id===id)!,...gone];items=items.filter(i=>i.id!==id);}),
  restore:vi.fn(async(id:string)=>{items=[...items,gone.find(i=>i.id===id)!].sort((a,b)=>b.at-a.at);gone=gone.filter(i=>i.id!==id);}),
  removed:vi.fn(async()=>gone.map(({thumb:_,...rest})=>rest))};
 r.io.history=history;return history;
}
const type=(root:HTMLElement,label:string,text:string)=>{const f=field(root,label);f.value=text;f.dispatchEvent(new Event("input"));};
const strip=(root:HTMLElement)=>[...root.querySelectorAll(".sketch-history-item")].map(b=>b.textContent);
it("keeps a draft in the history with its name, and keeping it again updates that entry",async()=>{
 const r=rig();const history=withHistory(r);let root=await r.open();r.edit("logo");
 type(root,"Sketch name","Bigger logo");type(root,"Sketch note","Twice the size");button(root,"Save as draft").click();await flush();
 expect(history.keep).toHaveBeenCalledTimes(1);expect(vi.mocked(history.keep).mock.calls[0][0]).toEqual({id:null,name:"Bigger logo",note:"Twice the size",kind:"draft",scene:scene("logo")});
 expect(vi.mocked(r.io.save).mock.calls.at(-1)![0]).toEqual({scene:scene("logo"),note:"Twice the size",name:"Bigger logo",entry:"new-1"});
 root=await r.open();expect(strip(root)).toEqual(["Bigger logoDraft"]);expect(root.querySelector(".sketch-history-item")!.getAttribute("aria-current")).toBe("true");
 r.edit("logo-left");button(root,"Save as draft").click();await flush();
 expect(vi.mocked(history.keep).mock.calls[1][0]).toEqual({id:"new-1",name:"Bigger logo",note:"Twice the size",kind:"draft",scene:scene("logo-left")});
});
it("keeps a draft reopened from disk as the entry it was kept as",async()=>{
 const r=rig({scene:scene("saved"),note:"Move the heading",name:"Header",entry:"old-1"});const history=withHistory(r,[{id:"old-1",name:"Header",note:"Move the heading",kind:"draft",at:1,thumb:null}]);
 const root=await r.open();r.edit("saved-2");button(root,"Save as draft").click();await flush();
 expect(vi.mocked(history.keep).mock.calls[0][0].id).toBe("old-1");
});
it("shows past sketches by name under the panel, and clicking one opens it after keeping the current one",async()=>{
 const r=rig();const history=withHistory(r,[{id:"a1",name:"Red button",kind:"attached",at:2,thumb:"data:image/png;base64,AA=="},{id:"d1",name:"",kind:"draft",at:1,thumb:null}]);
 const root=await r.open();expect(strip(root)).toEqual(["Red buttonAttached","Untitled sketchDraft"]);
 expect(root.querySelector(".sketch-history img")!.getAttribute("src")).toBe("data:image/png;base64,AA==");
 r.edit("current");root.querySelector<HTMLButtonElement>('[aria-label="Open draft sketch Untitled sketch"]')!.click();await flush();
 expect(vi.mocked(history.keep).mock.calls[0][0]).toEqual({id:null,name:"",note:"",kind:"draft",scene:scene("current")});
 expect(history.scene).toHaveBeenCalledWith("d1");expect(r.destroy).toHaveBeenCalledTimes(1);expect(r.mount.mock.calls.at(-1)![1]).toBe(scene("kept-d1"));
 expect(vi.mocked(r.io.save).mock.calls.at(-1)![0]).toEqual({scene:scene("kept-d1"),note:"",name:"",entry:"d1"});
 expect(strip(root)).toEqual(["Untitled sketchDraft","Red buttonAttached","Untitled sketchDraft"]);
 expect([...root.querySelectorAll(".sketch-history-item")].map(b=>b.getAttribute("aria-current"))).toEqual([null,null,"true"]);
 root.querySelector<HTMLButtonElement>('[aria-label="Open attached sketch Red button"]')!.click();await flush();
 expect(field(root,"Sketch note").value).toBe("Red button");expect(r.mount.mock.calls.at(-1)![1]).toBe(scene("kept-a1"));
 // What was sent stays as it was: the reopened copy is a new draft.
 expect(vi.mocked(r.io.save).mock.calls.at(-1)![0]).toEqual({scene:scene("kept-a1"),note:"Red button",name:""});
 // Switching away from sketches opened and left unchanged keeps no copies of them.
 root.querySelector<HTMLButtonElement>('[aria-label="Open draft sketch Untitled sketch"]')!.click();await flush();
 expect(history.keep).toHaveBeenCalledTimes(1);expect(r.mount.mock.calls.at(-1)![1]).toBe(scene("current"));
});
it("opening a kept sketch while expanded keeps the keyboard in the sketch, so Escape still collapses it",async()=>{
 const r=rig();withHistory(r,[{id:"d1",name:"Logo",kind:"draft",at:1,thumb:null}]);const root=await r.open();
 root.querySelector<HTMLButtonElement>(".sketch-expand")!.click();
 const item=root.querySelector<HTMLButtonElement>('[aria-label="Open draft sketch Logo"]')!;item.focus();item.click();await flush();
 expect(field(root,"Sketch note").value).toBe("Logo");expect(item.isConnected).toBe(false);
 expect(root.contains(document.activeElement)).toBe(true);
 document.activeElement!.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));
 expect(root.classList.contains("expanded")).toBe(false);
});
it("keeps edits made while the sketch to open is still being read",async()=>{
 const r=rig();const history=withHistory(r,[{id:"d1",name:"Logo",kind:"draft",at:1,thumb:null}]);let read:(s:string)=>void=()=>{};
 history.scene=vi.fn(()=>new Promise<string>(resolve=>{read=resolve;}));
 const root=await r.open();r.edit("first");root.querySelector<HTMLButtonElement>('[aria-label="Open draft sketch Logo"]')!.click();await flush();
 expect(vi.mocked(history.keep).mock.calls[0][0].scene).toBe(scene("first"));
 r.edit("second");read(scene("logo"));await flush();
 expect(vi.mocked(history.keep).mock.calls[1][0]).toEqual({id:"new-1",name:"",note:"",kind:"draft",scene:scene("second")});
 expect(r.mount.mock.calls.at(-1)![1]).toBe(scene("logo"));
});
it("records an attached sketch in the history as the draft entry it was kept as",async()=>{
 const r=rig({scene:scene("saved"),note:"Move the heading",entry:"old-1"});const history=withHistory(r,[{id:"old-1",name:"Move the heading",kind:"draft",at:1,thumb:null}]);
 const root=await r.open();root.querySelector<HTMLButtonElement>(".primary")!.click();await flush();
 expect(r.io.attach).toHaveBeenCalledTimes(1);
 expect(vi.mocked(history.keep).mock.calls[0][0]).toEqual({id:"old-1",name:"",note:"Move the heading",kind:"attached",scene:scene("saved")});
 expect(inlineSketch("p1")).toBeNull();
});
it("keeps a draft restored from disk into its entry before switching, since it may hold later edits",async()=>{
 const r=rig({scene:scene("later"),note:"Logo",entry:"d1"});const history=withHistory(r,[{id:"d1",name:"Logo",kind:"draft",at:2,thumb:null},{id:"a1",name:"Button",kind:"attached",at:1,thumb:null}]);
 const root=await r.open();root.querySelector<HTMLButtonElement>('[aria-label="Open attached sketch Button"]')!.click();await flush();
 expect(history.keep).toHaveBeenCalledTimes(1);expect(vi.mocked(history.keep).mock.calls[0][0]).toEqual({id:"d1",name:"",note:"Logo",kind:"draft",scene:scene("later")});
 expect(r.mount.mock.calls.at(-1)![1]).toBe(scene("kept-a1"));
});
it("a sketch reopened from the history can be added to the Library as it was reopened",async()=>{
 const r=rig();withHistory(r,[{id:"a1",name:"Red button",kind:"attached",at:2,thumb:null}]);
 const root=await r.open();const snapshot=root.querySelector<HTMLButtonElement>(".sketch-snapshot")!;
 expect(snapshot.disabled).toBe(true);
 root.querySelector<HTMLButtonElement>('[aria-label="Open attached sketch Red button"]')!.click();await flush();
 expect(snapshot.disabled).toBe(false);snapshot.click();
 expect(vi.mocked(r.io.snapshot).mock.calls[0][0]).toEqual({scene:scene("kept-a1"),note:"Red button",name:""});
});
it("reopens a kept sketch with both its name and its note, and lists an unnamed one by its note",async()=>{
 const r=rig();const history=withHistory(r,[{id:"d1",name:"Header",note:"Make it wider",kind:"draft",at:2,thumb:null},{id:"d2",name:"",note:"Move the logo",kind:"draft",at:1,thumb:null}]);
 const root=await r.open();expect(strip(root)).toEqual(["HeaderDraft","Move the logoDraft"]);
 root.querySelector<HTMLButtonElement>('[aria-label="Open draft sketch Header"]')!.click();await flush();
 expect([field(root,"Sketch name").value,field(root,"Sketch note").value]).toEqual(["Header","Make it wider"]);
 expect(vi.mocked(r.io.save).mock.calls.at(-1)![0]).toEqual({scene:scene("kept-d1"),note:"Make it wider",name:"Header",entry:"d1"});
 // A rename alone is a change to keep before switching away.
 type(root,"Sketch name","Wide header");root.querySelector<HTMLButtonElement>('[aria-label="Open draft sketch Move the logo"]')!.click();await flush();
 expect(history.keep).toHaveBeenCalledTimes(2);expect(vi.mocked(history.keep).mock.calls[1][0]).toEqual({id:"d1",name:"Wide header",note:"Make it wider",kind:"draft",scene:scene("kept-d1")});
 expect([field(root,"Sketch name").value,field(root,"Sketch note").value]).toEqual(["","Move the logo"]);
});
it("Save as draft puts nothing in the history until an unnamed sketch has its name",async()=>{
 const r=rig();const history=withHistory(r);const root=await r.open();r.edit("logo");
 button(root,"Save as draft").click();await flush();expect(history.keep).not.toHaveBeenCalled();
 type(root,"Sketch name","Logo");field(root,"Sketch name").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));await flush();
 expect(vi.mocked(history.keep).mock.calls.map(c=>c[0])).toEqual([{id:null,name:"Logo",note:"",kind:"draft",scene:scene("logo")}]);
});
const discardX=(root:HTMLElement)=>root.querySelector<HTMLButtonElement>('button.sketch-discard[aria-label="Discard sketch"]')!;
const dialogButton=(label:string)=>[...document.querySelectorAll<HTMLButtonElement>("dialog.confirm-dialog button")].find(b=>b.textContent===label)!;
const three:SketchHistoryItem[]=[{id:"d3",name:"Header",kind:"draft",at:3,thumb:null},{id:"a2",name:"Red button",kind:"attached",at:2,thumb:null},{id:"d1",name:"",kind:"draft",at:1,thumb:null}];
const bin=(root:HTMLElement,name:string)=>root.querySelector<HTMLButtonElement>(`[aria-label="Remove sketch ${name}"]`)!;
const ids=(root:HTMLElement)=>[...root.querySelectorAll<HTMLElement>("[data-entry]")].map(row=>row.dataset.entry);
const removedLine=(root:HTMLElement)=>root.querySelector<HTMLElement>(".sketch-history-removed")!;
it("measures where the drawing ends on expanding, and no more once the sketch is discarded",async()=>{
 const stop=vi.spyOn(ResizeObserver.prototype,"disconnect");const r=rig();const root=await r.open();
 vi.spyOn(root.querySelector(".inline-sketch-editor")!,"getBoundingClientRect").mockReturnValue({bottom:innerHeight-291} as DOMRect);
 root.querySelector<HTMLButtonElement>(".sketch-expand")!.click();
 expect(document.body.style.getPropertyValue("--sketch-floor")).toBe("291px");
 expect(stop).not.toHaveBeenCalled();dropSketches(new Set());expect(stop).toHaveBeenCalledTimes(1);stop.mockRestore();
});
it.each([["name",""],["note of an unnamed sketch","note"]])("cuts a long %s short in the line about a removed sketch, keeping why a Remove failed and the Undo",async(_,note)=>{
 const r=rig();const name="🎨"+"n".repeat(999);const history=withHistory(r,[{...three[0],...(note?{name:"",note:name}:{name})}]);const root=await r.open();
 const cut="🎨nnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnn…";
 vi.mocked(history.remove).mockRejectedValueOnce({message:"The disk is full."});bin(root,name).click();await flush();
 expect(removedLine(root).textContent).toBe(`Couldn't remove ${cut}: The disk is full.`);
 bin(root,name).click();await flush();
 expect(removedLine(root).textContent).toBe(`Removed ${cut}. You can undo this for a day. Undo`);
});
it("removes a past sketch, offers Undo for the last one removed, and Undo puts it back where it was",async()=>{
 const r=rig();const history=withHistory(r,[...three]);const root=await r.open();
 expect(removedLine(root).hidden).toBe(true);
 const pressed=bin(root,"Red button");pressed.focus();pressed.click();await flush();
 expect(history.remove).toHaveBeenCalledWith("a2");expect(strip(root)).toEqual(["HeaderDraft","Untitled sketchDraft"]);
 expect(removedLine(root).textContent).toBe("Removed Red button. You can undo this for a day. Undo");
 expect(document.activeElement).toBe(bin(root,"Untitled sketch"));
 bin(root,"Untitled sketch").click();await flush();expect(document.activeElement).toBe(bin(root,"Header"));
 bin(root,"Header").click();await flush();
 expect(root.querySelector<HTMLElement>(".sketch-history")!.hidden).toBe(true);expect(document.activeElement).toBe(removedLine(root).querySelector("button"));
 button(root,"Undo").click();await flush();expect(strip(root)).toEqual(["HeaderDraft"]);
 expect(removedLine(root).textContent).toContain("Removed Untitled sketch.");
 button(root,"Undo").click();await flush();button(root,"Undo").click();await flush();
 expect(strip(root)).toEqual(["HeaderDraft","Red buttonAttached","Untitled sketchDraft"]);expect(removedLine(root).hidden).toBe(true);
});
it("a removed sketch still has its channel once Undo brings it back, even when the list can't be read again",async()=>{
 const r=rig();const reopened=vi.fn();r.io.reopened=reopened;
 const history=withHistory(r,[{id:"d1",name:"Header",kind:"draft",at:1,thumb:null,channel:"c1"}]);
 const root=await r.open();root.querySelector<HTMLButtonElement>(".sketch-history-remove")!.click();await flush();expect(strip(root)).toEqual([]);
 vi.mocked(history.list).mockRejectedValue(Error("The disk is full."));
 press(root,"Undo");await flush();
 root.querySelector<HTMLButtonElement>('[aria-label="Open draft sketch Header"]')!.click();await flush();
 expect(reopened).toHaveBeenCalledTimes(1);expect(reopened.mock.calls[0][0].channel).toBe("c1");
});
it("says which sketch was removed by its name, else its note, and Undo brings back both",async()=>{
 const r=rig();withHistory(r,[{id:"d2",name:"Header",note:"Make it wider",kind:"draft",at:2,thumb:null},{id:"d1",name:"",note:"Move the logo",kind:"draft",at:1,thumb:null}]);
 const root=await r.open();bin(root,"Move the logo").click();await flush();
 expect(removedLine(root).textContent).toContain("Removed Move the logo.");
 bin(root,"Header").click();await flush();expect(removedLine(root).textContent).toContain("Removed Header.");
 button(root,"Undo").click();await flush();openIt(root,"Open draft sketch Header");await flush();
 expect([field(root,"Sketch name").value,field(root,"Sketch note").value]).toEqual(["Header","Make it wider"]);
});
it("a named sketch removed while open isn't kept again on opening another, unless it was renamed since",async()=>{
 for(const renamed of [false,true]){
  const r=rig({scene:scene("kept-d2"),note:"Make it wider",name:"Header",entry:"d2"});
  const history=withHistory(r,[{id:"d2",name:"Header",note:"Make it wider",kind:"draft",at:2,thumb:null},{id:"a1",name:"Red button",kind:"attached",at:1,thumb:null}]);
  const root=await r.open();bin(root,"Header").click();await flush();if(renamed)type(root,"Sketch name","Wide header");
  openIt(root,"Open attached sketch Red button");await flush();
  expect(field(root,"Sketch note").value).toBe("Red button");
  expect(vi.mocked(history.keep).mock.calls.map(([k])=>k.name)).toEqual(renamed?["Wide header"]:[]);
  dropSketches(new Set());
 }
});
it("closing an unnamed sketch from elsewhere, as the Chat tab does, keeps it without asking for a name",async()=>{
 const r=rig();const history=withHistory(r);const root=await r.open();r.edit("logo");
 keepInlineSketch("p1");await flush();
 expect(inlineSketch("p1")).toBeNull();expect(root.classList.contains("naming")).toBe(false);
 expect(vi.mocked(history.keep).mock.calls.map(([k])=>k.scene)).toEqual([scene("logo")]);
});
it("still offers Undo when the sketch is closed and opened again",async()=>{
 const r=rig();withHistory(r,[...three]);const root=await r.open();bin(root,"Header").click();await flush();
 dropSketches(new Set());const again=await r.open();
 expect(removedLine(again).textContent).toContain("Removed Header.");
});
it("removing the entry of the sketch that is open leaves the sketch, and keeping it makes a new entry",async()=>{
 const r=rig({scene:scene("saved"),note:"Header",entry:"d3"});const history=withHistory(r,[...three]);const root=await r.open();
 bin(root,"Header").click();await flush();
 expect(inlineSketch("p1")).toBe(root);expect(field(root,"Sketch note").value).toBe("Header");
 keepInlineSketch("p1");await flush();
 expect(history.keep).toHaveBeenCalledTimes(1);expect(ids(root)).toEqual(["new-1","a2","d1"]);
 // Undo still has the one removed, and later keeps update the new one.
 button(root,"Undo").click();await flush();expect(ids(root)).toContain("d3");
});
it("says why a sketch couldn't be removed or brought back, and keeps showing it",async()=>{
 const r=rig();const history=withHistory(r,[...three]);const root=await r.open();
 vi.mocked(history.remove).mockRejectedValueOnce({kind:"failed",message:"The disk is full."});
 bin(root,"Header").click();await flush();
 expect(removedLine(root).textContent).toBe("Couldn't remove Header: The disk is full.");expect(strip(root)).toHaveLength(3);
 bin(root,"Header").click();await flush();expect(strip(root)).toHaveLength(2);
 removedLine(root).querySelector("button")!.focus();
 vi.mocked(history.restore).mockRejectedValueOnce({kind:"invalid",message:"That sketch can't be brought back any more."});
 button(root,"Undo").click();await flush();expect(removedLine(root).textContent).toBe("Couldn't bring that sketch back: That sketch can't be brought back any more. Removed Header. You can undo this for a day. Undo");
 // Undo is still there to try again, and holds focus.
 const undo=removedLine(root).querySelector("button")!;expect(document.activeElement).toBe(undo);
 undo.click();await flush();expect(strip(root)).toHaveLength(3);expect(removedLine(root).hidden).toBe(true);
});
const openIt=(root:HTMLElement,label:string)=>root.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click();
const held=<A extends unknown[],V>(fn:(...a:A)=>Promise<V>)=>{let go:()=>void=()=>{};const real=vi.mocked(fn).getMockImplementation()!;
 vi.mocked(fn).mockImplementationOnce(async(...a:A)=>{await new Promise<void>(resolve=>{go=resolve;});return real(...a);});return()=>go();};
it("a sketch removed while it is being opened isn't opened",async()=>{
 const r=rig();const history=withHistory(r,[...three]);const root=await r.open();
 const read=held(history.scene);openIt(root,"Open draft sketch Header");await flush();
 bin(root,"Header").click();await flush();expect(history.remove).toHaveBeenCalledWith("d3");
 read();await flush();
 expect(field(root,"Sketch note").value).toBe("");expect(vi.mocked(r.io.save).mock.calls.some(([d])=>d?.entry==="d3")).toBe(false);
});
it("a sketch whose bin was pressed while the current one was being kept isn't opened, and the Remove isn't called failed",async()=>{
 const r=rig();const history=withHistory(r,[...three]);const root=await r.open();r.edit("current");
 // The canvas can't be read just after it mounts, as the real one can't.
 const mount=r.mount.getMockImplementation()!;r.mount.mockImplementation((host,initial,change)=>({...mount(host,initial,change),toScene:()=>{throw Error("The canvas isn't ready yet.");}}));
 const keep=held(history.keep),remove=held(history.remove);
 openIt(root,"Open attached sketch Red button");await flush();bin(root,"Red button").click();await flush();
 keep();await flush();expect(field(root,"Sketch note").value).toBe("");
 remove();await flush();
 expect(r.mount).toHaveBeenCalledTimes(1);expect(removedLine(root).textContent).toBe("Removed Red button. You can undo this for a day. Undo");
});
it("after a restart the open sketch still knows which entry was removed",async()=>{
 for(const then of ["switch","undo"]){
  let disk:SketchDraft|null={scene:scene("kept-d3"),note:"Header",entry:"d3"};const r=rig(disk);const history=withHistory(r,[...three]);
  r.io.load=vi.fn(async()=>disk);r.io.save=vi.fn(async draft=>{disk=draft;});
  let root=await r.open();bin(root,"Header").click();await flush();
  dropSketches(new Set());root=await r.open();
  if(then==="switch"){openIt(root,"Open attached sketch Red button");await flush();expect(history.keep).not.toHaveBeenCalled();expect(ids(root)).toEqual(["a2","d1"]);}
  else{button(root,"Undo").click();await flush();r.edit("more");keepInlineSketch("p1");await flush();expect(ids(await r.open())).toEqual(["d3","a2","d1"]);}
  dropSketches(new Set());
 }
});
it("a second press of the bin or of Undo does nothing while the first is under way",async()=>{
 const r=rig();const history=withHistory(r,[...three]);const root=await r.open();
 let go=held(history.remove);const pressed=bin(root,"Header");pressed.click();pressed.click();await flush();go();await flush();
 expect(history.remove).toHaveBeenCalledTimes(1);expect(removedLine(root).textContent).toBe("Removed Header. You can undo this for a day. Undo");
 go=held(history.restore);const undo=removedLine(root).querySelector("button")!;undo.click();undo.click();await flush();go();await flush();
 expect(history.restore).toHaveBeenCalledTimes(1);expect(removedLine(root).hidden).toBe(true);
 // Done with, the same sketch can be removed again.
 bin(root,"Header").click();await flush();expect(history.remove).toHaveBeenCalledTimes(2);
});
it("Undo of the open sketch's entry makes it a draft of that entry again, but not once it became another sketch",async()=>{
 for(const then of ["stay","switch","keep"]){
  const r=rig({scene:scene("kept-d3"),note:"Header",entry:"d3"});const history=withHistory(r,[...three]);let root=await r.open();
  bin(root,"Header").click();await flush();
  if(then==="switch"){openIt(root,"Open attached sketch Red button");await flush();}
  if(then==="keep"){keepInlineSketch("p1");await flush();root=await r.open();}
  button(root,"Undo").click();await flush();vi.mocked(history.keep).mockClear();
  expect(root.querySelector('[data-entry="d3"] [aria-current]')!==null).toBe(then==="stay");
  r.edit("more");keepInlineSketch("p1");await flush();
  expect(vi.mocked(history.keep).mock.calls[0][0].id).toBe({stay:"d3",switch:null,keep:"new-1"}[then]);
  dropSketches(new Set());
 }
});
it("a failed Remove is still said after another sketch finishes opening",async()=>{
 const r=rig();const history=withHistory(r,[...three]);const root=await r.open();
 const read=held(history.scene);openIt(root,"Open attached sketch Red button");await flush();
 vi.mocked(history.remove).mockRejectedValueOnce({message:"The disk is full."});
 bin(root,"Header").click();read();await flush();
 expect(field(root,"Sketch note").value).toBe("Red button");expect(removedLine(root).textContent).toBe("Couldn't remove Header: The disk is full.");
});
it("opening another sketch right after the bin doesn't put the removed one back",async()=>{
 const r=rig({scene:scene("kept-d3"),note:"Header",entry:"d3"});const history=withHistory(r,[...three]);const root=await r.open();
 bin(root,"Header").click();openIt(root,"Open attached sketch Red button");await flush();
 expect(field(root,"Sketch note").value).toBe("Red button");expect(history.keep).not.toHaveBeenCalled();
});
it("a Remove during an attach leaves its message",async()=>{
 const r=rig({scene:scene("kept-d3"),note:"Header",entry:"d3"});withHistory(r,[...three]);const root=await r.open();
 let done:()=>void=()=>{};r.io.attach=vi.fn(()=>new Promise<void>(resolve=>{done=resolve;}));
 button(root,"Send to chat").click();await flush();bin(root,"Header").click();await flush();
 expect(root.querySelector('[role="status"]')!.textContent).toBe("Attaching this revision…");expect(ids(root)).toEqual(["a2","d1"]);
 done();await flush();const again=await r.open();expect(ids(again)).toEqual(["new-1","a2","d1"]);
});
it("offers Undo again when the history can't be read after a failure",async()=>{
 for(const unread of ["list","removed"] as const){
  const r=rig();const history=withHistory(r,[...three]);const root=await r.open();bin(root,"Header").click();await flush();
  removedLine(root).querySelector("button")!.focus();
  vi.mocked(history.restore).mockRejectedValueOnce({message:"The disk is full."});
  vi.mocked(history[unread]).mockRejectedValueOnce({message:"The disk is full."});
  button(root,"Undo").click();await flush();
  expect(removedLine(root).textContent).toBe("Couldn't bring that sketch back: The disk is full. Removed Header. You can undo this for a day. Undo");
  expect(document.activeElement).toBe(removedLine(root).querySelector("button"));
  button(root,"Undo").click();await flush();expect(strip(root)).toHaveLength(3);
  dropSketches(new Set());
 }
});
it("shows each Remove and Undo that went through, whichever list can't be read after it",async()=>{
 for(const unread of [["list"],["removed"],["list","removed"]] as const){
  const r=rig();const history=withHistory(r,[...three]);const root=await r.open();
  const fail=()=>unread.forEach(read=>vi.mocked(history[read]).mockRejectedValueOnce({message:"The disk is full."}));
  bin(root,"Red button").click();await flush();
  fail();bin(root,"Header").click();await flush();
  expect(strip(root)).toEqual(["Untitled sketchDraft"]);expect(removedLine(root).textContent).toContain("Removed Header.");
  fail();button(root,"Undo").click();await flush();expect(history.restore).toHaveBeenCalledWith("d3");
  expect(strip(root)).toContain("Untitled sketchDraft");expect(removedLine(root).textContent).toContain("Removed Red button.");
  // Its own row is back even with neither list read.
  expect(strip(root)).toEqual(["HeaderDraft","Untitled sketchDraft"]);
  dropSketches(new Set());
 }
});
it("a removed sketch reopened from its saved draft isn't brought back either, unless the draft held later edits",async()=>{
 for(const later of [false,true]){
  const r=rig({scene:later?scene("later"):scene("kept-d3"),note:"Header",entry:"d3"});const history=withHistory(r,[...three]);const root=await r.open();
  bin(root,"Header").click();await flush();
  root.querySelector<HTMLButtonElement>('[aria-label="Open attached sketch Red button"]')!.click();await flush();
  expect(field(root,"Sketch note").value).toBe("Red button");
  expect(vi.mocked(history.keep).mock.calls.map(([k])=>k.scene)).toEqual(later?[scene("later")]:[]);
  expect(ids(root)).toEqual([...(later?["new-1"]:[]),"a2","d1"]);
  dropSketches(new Set());
 }
});
it("an attached sketch opened and removed after a restart isn't brought back as a draft, unless its drawing or note changed",async()=>{
 for(const changed of ["","drawing","note"]){
  // Opened from its thumbnail before the restart: an attached sketch's draft names no entry.
  const r=rig({scene:changed==="drawing"?scene("later"):scene("kept-a2"),note:changed==="note"?"Blue button":"Red button"});
  const history=withHistory(r,[...three]);const root=await r.open();
  bin(root,"Red button").click();await flush();
  openIt(root,"Open draft sketch Header");await flush();
  expect(field(root,"Sketch note").value).toBe("Header");
  expect(vi.mocked(history.keep).mock.calls.map(([k])=>[k.scene,k.note])).toEqual({"":[],drawing:[[scene("later"),"Red button"]],note:[[scene("kept-a2"),"Blue button"]]}[changed]);
  expect(ids(root)).toEqual([...(changed?["new-1"]:[]),"d3","d1"]);
  dropSketches(new Set());
 }
});
it("nor is a named one, unless its name or note changed",async()=>{
 for(const changed of ["","name","note"]){
  const r=rig({scene:scene("kept-a2"),name:changed==="name"?"Blue button":"Red button",note:changed==="note"?"Make it blue":"Make it red"});
  const history=withHistory(r,[{id:"a2",name:"Red button",note:"Make it red",kind:"attached",at:2,thumb:null},...three.filter(item=>item.id!=="a2")]);const root=await r.open();
  bin(root,"Red button").click();await flush();
  openIt(root,"Open draft sketch Header");await flush();
  expect(field(root,"Sketch note").value).toBe("Header");
  expect(vi.mocked(history.keep).mock.calls).toHaveLength(changed?1:0);
  dropSketches(new Set());
 }
});
it("opening another sketch doesn't bring back the open one just removed, unless it was drawn on since",async()=>{
 const pick=(root:HTMLElement,label:string)=>root.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click();
 for(const drawnOn of [false,true]){
  const r=rig();const history=withHistory(r,[...three]);const root=await r.open();
  pick(root,"Open draft sketch Header");await flush();vi.mocked(history.keep).mockClear();
  bin(root,"Header").click();await flush();
  if(drawnOn)r.edit("more");
  pick(root,"Open attached sketch Red button");await flush();
  expect(field(root,"Sketch note").value).toBe("Red button");
  expect(history.keep).toHaveBeenCalledTimes(drawnOn?1:0);expect(strip(root).filter(name=>name==="HeaderDraft")).toHaveLength(drawnOn?1:0);
  dropSketches(new Set());
 }
});
it("waits for a keep under way before removing, and an older listing never draws a removed sketch again",async()=>{
 const r=rig();const history=withHistory(r,[...three]);const root=await r.open();r.edit("new");
 let kept:()=>void=()=>{};const keep=vi.mocked(history.keep).getMockImplementation()!;
 vi.mocked(history.keep).mockImplementationOnce(async(k,t)=>{await new Promise<void>(resolve=>{kept=resolve;});return keep(k,t);});
 keepInlineSketch("p1");await flush();bin(root,"Header").click();await flush();expect(history.remove).not.toHaveBeenCalled();
 // The listing after the keep is slow: it answers only once the removal has been drawn.
 let answer:()=>void=()=>{};const before=[...three];
 vi.mocked(history.list).mockImplementationOnce(()=>new Promise(resolve=>{answer=()=>resolve(before);}));
 kept();await flush();expect(history.remove).toHaveBeenCalledWith("d3");
 expect(strip(root)).toEqual(["Untitled sketchDraft","Red buttonAttached","Untitled sketchDraft"]);
 answer();await flush();expect(strip(root)).toEqual(["Untitled sketchDraft","Red buttonAttached","Untitled sketchDraft"]);
});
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
it("discards an expanded sketch: the question keeps its focus, Cancel leaves the sketch expanded, and focus is free afterwards",async()=>{
 const r=rig();const root=await r.open();r.edit("stroke");root.querySelector<HTMLButtonElement>(".sketch-expand")!.click();
 discardX(root).click();expect(document.activeElement).toBe(dialogButton("Cancel"));
 dialogButton("Cancel").click();await flush();
 expect(root.classList.contains("expanded")).toBe(true);expect(document.activeElement).toBe(discardX(root));
 discardX(root).click();dialogButton("Discard sketch").click();await flush();expect(inlineSketch("p1")).toBeNull();
 const behind=document.createElement("button");document.body.append(behind);behind.focus();expect(document.activeElement).toBe(behind);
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
 r.edit("late stroke");field(root,"Sketch note").dispatchEvent(new Event("input"));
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
it("a draft left by an attach whose clean-up failed is kept as a sketch of its own once it is opened again",async()=>{
 const r=rig({scene:scene("saved"),note:"",name:"Logo",entry:"old-1"});let disk:unknown={scene:scene("saved"),note:"",name:"Logo",entry:"old-1"};
 r.io.save=vi.fn(async draft=>{if(draft===null)throw Error("disk busy");disk=draft;});
 withHistory(r,[{id:"old-1",name:"Logo",kind:"draft",at:1,thumb:null}]);
 const root=await r.open();root.querySelector<HTMLButtonElement>(".primary")!.click();await flush();
 expect(root.textContent).toContain("Couldn't clear its saved draft");
 dropSketches(new Set());
 // The core makes a new entry for it, since the one it names is attached.
 const again=rig(disk as never);const history=withHistory(again,[{id:"old-1",name:"Logo",kind:"attached",at:2,thumb:null}]);
 history.keep=vi.fn(async()=>({id:"new-1"}));
 const root2=await again.open();again.edit("later");button(root2,"Save as draft").click();await flush();
 expect(vi.mocked(history.keep).mock.calls[0][0]).toEqual({id:"old-1",name:"Logo",note:"",kind:"draft",scene:scene("later")});
 expect(vi.mocked(again.io.save).mock.calls.at(-1)![0]).toEqual({scene:scene("later"),note:"",name:"Logo",entry:"new-1"});
});
it("a discard's question says a copy stays for a sketch reopened from an attached one, and one edited after attaching",async()=>{
 const detail=()=>document.querySelector("dialog.confirm-dialog p")!.textContent;
 const stays="Its drawing and note are deleted from this Mac. Any copy of it in your sketches stays.";
 const r=rig();withHistory(r,[{id:"a1",name:"Red button",kind:"attached",at:2,thumb:null}]);
 const root=await r.open();root.querySelector<HTMLButtonElement>('[aria-label="Open attached sketch Red button"]')!.click();await flush();
 discardX(root).click();expect(detail()).toBe(stays);
 document.querySelector<HTMLButtonElement>("dialog.confirm-dialog .confirm-dialog-cancel")!.click();dropSketches(new Set());
 // Attached for the first time, with strokes drawn while it went.
 const late=rig({scene:scene("saved"),note:"Logo"});const history=withHistory(late,[]);let sent:()=>void=()=>{};
 late.io.attach=vi.fn(()=>new Promise<void>(resolve=>{sent=resolve;}));
 history.keep=vi.fn(async()=>{history.list=vi.fn(async()=>[{id:"new-1",name:"Logo",kind:"attached" as const,at:3,thumb:null}]);return{id:"new-1"};});
 const other=await late.open();other.querySelector<HTMLButtonElement>(".primary")!.click();await flush();late.edit("more");sent();await flush();
 expect(other.textContent).toContain("Your later edits remain a draft.");
 discardX(other).click();expect(detail()).toBe(stays);
});
it("a discard's question says any copy in the sketch history stays, whether or not the history could be read",async()=>{
 const detail=()=>document.querySelector("dialog.confirm-dialog p")!.textContent;
 // Reopened from disk as a draft kept in the history.
 const kept=rig({scene:scene("saved"),note:"Move the heading",entry:"h1"});withHistory(kept,[{id:"h1",name:"Move the heading",kind:"draft",at:1,thumb:null}]);const root=await kept.open();
 discardX(root).click();
 expect(detail()).toBe("Its drawing and note are deleted from this Mac. Any copy of it in your sketches stays.");
 document.querySelector<HTMLButtonElement>("dialog.confirm-dialog .confirm-dialog-cancel")!.click();
 dropSketches(new Set());
 const unread=rig({scene:scene("saved"),note:"Move the heading"});withHistory(unread,[]).list=vi.fn(async()=>{throw Error("disk busy");});const other=await unread.open();
 discardX(other).click();
 expect(detail()).toBe("Its drawing and note are deleted from this Mac. Any copy of it in your sketches stays.");
});

const ada={id:"m1",name:"Ada"},bo={id:"m2",name:"Bo"};
/** A drawn-on sketch with its people picker open; `tick` picks them, `sendDm` presses Send DM. */
async function dmRig(){
 const r=rig();let answer:(error?:string)=>void=()=>{};
 const send=vi.fn((_draft:SketchDraft,_png:Blob,_to:{id:string}[])=>new Promise<void>((yes,no)=>{answer=error=>error?no(new Error(error)):yes();}));
 const dm={people:vi.fn(()=>[ada,bo]),groups:vi.fn(():DmGroup[]=>[]),send,sent:vi.fn()};r.io.dm=dm;r.io.attached=vi.fn();
 const root=await r.openFull();r.edit("first");press(root,"or Send as a DM");
 return{...r,dm,root,answer:async(error?:string)=>{answer(error);await flush();},tick:(id:string)=>root.querySelector<HTMLInputElement>(`[data-person="${id}"]`)!.click(),
  sendDm:async()=>{press(root,"Send DM");await flush();},status:()=>root.querySelector('[role="status"]')!.textContent};
}
it("sends a sketch as a DM to several people at once, then clears it and closes",async()=>{
 const r=await dmRig();const go=[...r.root.querySelectorAll<HTMLButtonElement>("button")].find(b=>b.textContent==="Send DM")!;
 expect(go.disabled).toBe(true);r.tick("m1");r.tick("m2");expect(go.disabled).toBe(false);await r.sendDm();
 expect(r.dm.send).toHaveBeenCalledWith({scene:scene("first"),note:"",name:""},expect.any(Blob),[ada,bo]);
 // Neither way to send works while it is on its way.
 expect(go.disabled).toBe(true);r.tick("m2");expect(go.disabled).toBe(true);expect(r.root.querySelector<HTMLButtonElement>(".sketch-actions .primary")!.disabled).toBe(true);
 await r.answer();
 expect(r.dm.sent).toHaveBeenCalledWith([ada,bo]);expect(r.io.attach).not.toHaveBeenCalled();expect(r.io.attached).not.toHaveBeenCalled();
 expect(r.io.save).toHaveBeenLastCalledWith(null);expect(inlineSketch("p1")).toBeNull();
});
it("a group ticks its people, each written to once, also when ticked by name; one of them unticked is left out",async()=>{
 const r=await dmRig();const cy={id:"m3",name:"Cy"};r.dm.people.mockReturnValue([ada,bo,cy]);
 r.dm.groups.mockReturnValue([{id:"g1",name:"Engineering",people:["m1","m2"],size:3},{id:"g2",name:"Design",people:["m2","m3"],size:2}]);r.tick("m1");inlineSketch("p1");
 const group=(id:string)=>r.root.querySelector<HTMLInputElement>(`[data-group="${id}"]`)!;
 const state=()=>["g1","g2"].map(id=>group(id).indeterminate?"some":group(id).checked?"all":"none");
 const ticked=()=>[...r.root.querySelectorAll<HTMLInputElement>("[data-person]:checked")].map(b=>b.dataset.person);
 expect([...r.root.querySelectorAll(".sketch-dm-group")].map(l=>l.textContent)).toEqual(["Engineering2 of 3 people","Design2 people"]);
 expect(state()).toEqual(["some","none"]);
 group("g1").click();expect(ticked()).toEqual(["m1","m2"]);expect(state()).toEqual(["all","some"]);
 group("g2").click();expect(ticked()).toEqual(["m1","m2","m3"]);
 group("g2").click();expect(ticked()).toEqual(["m1"]);expect(state()).toEqual(["some","none"]);
 group("g1").click();group("g2").click();r.tick("m3");expect(state()).toEqual(["all","some"]);
 await r.sendDm();expect(r.dm.send.mock.calls[0][2]).toEqual([ada,bo]);
});
it("keeps strokes drawn while a DM is on its way, whether it went or not",async()=>{
 for(const error of [undefined,"Couldn't send to Ada: offline"]){
  const r=await dmRig();r.tick("m1");await r.sendDm();r.edit("later");await r.answer(error);
  expect(inlineSketch("p1")).toBe(r.root);expect(r.status()).toBe(error??"The revision you chose is on its way. Your later edits remain a draft.");
  expect(vi.mocked(r.io.save).mock.calls.some(([draft])=>draft===null)).toBe(false);expect(r.dm.sent).not.toHaveBeenCalled();
  dropSketches(new Set());
 }
});
it("says who a DM didn't reach and stays open with the same people picked, to press again",async()=>{
 const r=await dmRig();r.tick("m1");r.tick("m2");await r.sendDm();await r.answer("On its way to Ada. Couldn't send to Bo: offline");
 expect(r.status()).toBe("On its way to Ada. Couldn't send to Bo: offline");expect(inlineSketch("p1")).toBe(r.root);
 await r.sendDm();expect(r.dm.send).toHaveBeenCalledTimes(2);await r.answer();expect(r.dm.sent).toHaveBeenCalledWith([ada,bo]);
});
it("Stop before the picture is made sends no DM; one that went first isn't sent again after Resume",async()=>{
 const r=await dmRig();let running=false;r.io.running=()=>running;r.tick("m1");await r.sendDm();
 expect(r.dm.send).not.toHaveBeenCalled();expect(r.status()).toContain("Stopped");
 running=true;await r.sendDm();running=false;stopped();await r.answer();
 expect(r.status()).toBe("Stopped. Sketch on its way. Its saved draft remains here; Resume to finish.");
 running=true;await r.sendDm();expect(r.dm.send).toHaveBeenCalledTimes(1);expect(inlineSketch("p1")).toBeNull();
});
it("a sketch that went to one place still goes to another: only the same people are skipped",async()=>{
 const r=await dmRig();let fail=true;r.io.save=vi.fn(async draft=>{if(draft===null&&fail)throw Error("disk busy");});
 r.tick("m1");await r.sendDm();await r.answer();expect(r.status()).toContain("Sketch on its way. Couldn't clear its saved draft");
 r.tick("m2");await r.sendDm();expect(r.dm.send).toHaveBeenCalledTimes(2);await r.answer();
 fail=false;press(r.root,"Send to chat");await flush();expect(r.io.attach).toHaveBeenCalledTimes(1);expect(r.io.attached).toHaveBeenCalled();
});
it("the picker takes in people as they are read, keeping who is picked, and says when there is no one",async()=>{
 const r=await dmRig();r.tick("m1");r.dm.people.mockReturnValue([ada,bo,{id:"m3",name:"Cy"}]);inlineSketch("p1");
 expect([...r.root.querySelectorAll<HTMLInputElement>("[data-person]")].map(b=>[b.dataset.person,b.checked])).toEqual([["m1",true],["m2",false],["m3",false]]);
 r.dm.people.mockReturnValue([]);inlineSketch("p1");
 expect(r.root.querySelector(".sketch-dm-people")!.textContent).toBe("There's no one to send it to yet. Invite people to this project from Share.");
 expect([...r.root.querySelectorAll<HTMLButtonElement>("button")].find(b=>b.textContent==="Send DM")!.disabled).toBe(true);
});
it("Send DM while everything is stopped says so in a sender's words",async()=>{
 const r=await dmRig();r.tick("m1");r.io.running=()=>false;await r.sendDm();
 expect(r.status()).toBe("Stopped. Resume before sending.");expect(r.dm.send).not.toHaveBeenCalled();
});
