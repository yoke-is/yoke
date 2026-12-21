// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TextBox } from "../voice/textBox";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const call = vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> => {
  if (cmd === "chat_send") return { type: "sent", id: "m1", at: Date.now(), text: a!.text, to: "p", label: "AD" };
  if (cmd === "chat_attach") return { path: a!.path, name: String(a!.path).split("/").pop(), thumb: "data:image/png;base64,AAAA" };
  if (cmd === "screenshot_access") return "granted";
  if (cmd === "screenshot_take") throw { kind: "failed", message: "no screen" };
  return null;
});
const app = {
  call,
  render: vi.fn(),
  refreshProject: vi.fn(),
  setView: vi.fn(),
  setMode: vi.fn(),
  initBeads: vi.fn(),
  showNotice: vi.fn(),
  statusWriter: vi.fn(),
  selectedProject: () => p,
  state: { role: "host", projects: [p], selected: "p" as string | null, status: new Map<string, unknown>(), beads: new Map(), mode: { kind: "view" } },
};
vi.mock("../app", () => app);
const open = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({ open }));
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

describe("the composer's attachments", () => {
  beforeEach(() => {
    vi.resetModules();
    store.clear();
    document.body.replaceChildren();
  });

  it("sit inside the message box above the words; a note about attaching sits above the box", async () => {
    const { composer } = await import("./composer");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    open.mockResolvedValue(["/Users/me/shot.png"]);
    document.querySelector<HTMLButtonElement>('[aria-label="Attach a file"]')!.click();
    await flush();
    const box = document.querySelector(".vc-box")!;
    const strip = box.querySelector(".attach-strip")!;
    expect(strip.querySelector("img.attach-thumb")).not.toBeNull();
    // Before the words, so the box grows taller to hold it.
    expect(strip.compareDocumentPosition(box.querySelector(".vc-field")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    document.querySelector<HTMLButtonElement>('[aria-label="Take a screenshot"]')!.click();
    await flush();
    const note = document.querySelector(".attach-note.error")!;
    expect(note.textContent).toContain("Couldn't take a screenshot");
    expect(box.contains(note)).toBe(false);
  });

  it("send with only an attachment: no words needed, and nothing to send without one", async () => {
    const { composer } = await import("./composer");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    const send = () => document.querySelector<HTMLButtonElement>(".vc-send")!;
    expect(send().disabled).toBe(true);
    open.mockResolvedValue(["/Users/me/shot.png"]);
    document.querySelector<HTMLButtonElement>('[aria-label="Attach a file"]')!.click();
    await flush();
    expect(send().disabled).toBe(false);
    send().click();
    await flush();
    expect(call).toHaveBeenCalledWith("chat_send", expect.objectContaining({ id: "p", text: "Attached:\n- /Users/me/shot.png" }));
    // Sent: nothing attached, nothing typed, Send is off again, and Enter sends nothing.
    expect(document.querySelector(".attach-strip")).toBeNull();
    expect(send().disabled).toBe(true);
    const enter = () => document.querySelector<TextBox>(".vc-text")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const sends = () => call.mock.calls.filter(([c]) => c === "chat_send").length;
    enter();
    await flush();
    expect(sends()).toBe(1);
    // Enter sends an attachment alone, like the button.
    document.querySelector<HTMLButtonElement>('[aria-label="Attach a file"]')!.click();
    await flush();
    enter();
    await flush();
    expect(sends()).toBe(2);
  });
});

describe("a screenshot from the clipboard or Finder", () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/J1sAAAAASUVORK5CYII=";
  const picture = `data:image/png;base64,${png}`;
  const saved = "/tmp/Drawing-new.png";

  beforeEach(() => {
    vi.resetModules();
    call.mockReset();
    store.clear();
    document.body.replaceChildren();
  });

  it.each([
    ["host", "paste"],
    ["host", "drop"],
    ["guest", "paste"],
    ["guest", "drop"],
  ])("attaches and sends a PNG as %s through %s", async (role, method) => {
    app.state.role = role;
    call.mockImplementation(async (cmd, args) => {
      if (cmd === "drawing_save") return saved;
      if (cmd === "chat_attach") return { path: args?.path, name: "Drawing-new.png", thumb: picture, image: picture };
      if (cmd === "chat_send" && role === "host") {
        return { type: "sent", id: "m1", at: Date.now(), text: args?.text, to: p.id, label: "AD" };
      }
      return null;
    });
    try {
      const { composer } = await import("./composer");
      const { resetAttachments } = await import("./attachments");
      const { observeStop } = await import("../stopSignal");
      observeStop(false);
      resetAttachments();
      const draw = () => document.body.replaceChildren(composer(p as never));
      app.render.mockImplementation(draw);
      draw();

      const file = new File([Uint8Array.from(atob(png), (byte) => byte.charCodeAt(0))], "Screen Shot.png", {
        type: method === "paste" ? "image/png" : "",
      });
      const event = new Event(method, { bubbles: true, cancelable: true });
      Object.defineProperty(event, method === "paste" ? "clipboardData" : "dataTransfer", {
        value: { files: [file], types: ["Files"], getData: () => "" },
      });
      document.querySelector<TextBox>(".vc-text")!.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      await vi.waitFor(() => expect(document.querySelector("img.attach-thumb")?.getAttribute("src")).toBe(picture));

      const send = document.querySelector<HTMLButtonElement>(".vc-send")!;
      expect(send.disabled).toBe(false);
      send.click();
      const image = `![Screen Shot.png](${picture})`;
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith("chat_send", expect.objectContaining({
        id: p.id, text: role === "host" ? `Attached:\n- ${saved}\n\n${image}` : image,
      })));
      if (role === "host") {
        expect(call).toHaveBeenCalledWith("drawing_save", { png });
        expect(call).toHaveBeenCalledWith("chat_attach", { id: p.id, path: saved });
      } else {
        expect(call.mock.calls.filter(([cmd]) => cmd === "drawing_save" || cmd === "chat_attach")).toEqual([]);
      }
      await vi.waitFor(() => expect(document.querySelector(".attach-strip")).toBeNull());
    } finally {
      app.state.role = "host";
    }
  });

  it("sends an invited person's picture once when they paste another while it is still sending", async () => {
    const other = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
    app.state.role = "guest";
    let sent!: () => void;
    call.mockImplementation(async (cmd) => {
      if (cmd === "chat_send") await new Promise<void>((done) => (sent = done));
      return null;
    });
    try {
      const { composer } = await import("./composer");
      const { resetAttachments } = await import("./attachments");
      const { observeStop } = await import("../stopSignal");
      observeStop(false);
      resetAttachments();
      const draw = () => document.body.replaceChildren(composer(p as never));
      app.render.mockImplementation(draw);
      draw();
      const paste = (bytes: string, name: string) => {
        const file = new File([Uint8Array.from(atob(bytes), (byte) => byte.charCodeAt(0))], name, { type: "image/png" });
        const event = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "clipboardData", { value: { files: [file], types: ["Files"], getData: () => "" } });
        document.querySelector<TextBox>(".vc-text")!.dispatchEvent(event);
      };
      const names = () => [...document.querySelectorAll("img.attach-thumb")].map((i) => i.getAttribute("alt"));

      paste(png, "First.png");
      await vi.waitFor(() => expect(names()).toHaveLength(1));
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      await vi.waitFor(() => expect(sent).toBeDefined());
      // While the first message is on its way, the second paste fits both pictures again.
      paste(other, "Second.png");
      await vi.waitFor(() => expect(names()).toHaveLength(2));
      sent();
      await vi.waitFor(() => expect(names()).toHaveLength(1));
      const sends = () => call.mock.calls.filter(([cmd]) => cmd === "chat_send").map(([, a]) => String(a?.text));
      expect(sends()).toEqual([`![First.png](data:image/png;base64,${png})`]);

      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      await vi.waitFor(() => expect(sends()).toHaveLength(2));
      sent();
      expect(sends()[1]).toBe(`![Second.png](data:image/png;base64,${other})`);
    } finally {
      app.state.role = "host";
    }
  });
});

it("stages a fresh sketch revision when only its note changes during an attachment",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const scene=JSON.stringify({type:"excalidraw",elements:[{id:"stroke"}],files:{}});let change:(value:{text:string;empty:boolean})=>void=()=>{};
 at.useCanvasAdapter(async()=>({mount:(_host,_initial,onChange)=>{change=onChange;return{destroy:vi.fn(),toScene:()=>scene,toPng:async()=>new Blob(["picture"])};},preview:async()=>new Blob(["picture"])}));
 let saves=0;let release:(file:unknown)=>void=()=>{};let held=false;
 call.mockImplementation(async(cmd:string,args?:Record<string,unknown>)=>{
  if(cmd==="drawing_save")return `/tmp/Sketch-${++saves}.png`;
  if(cmd==="sketch_draft")return null;
  if(cmd==="chat_attach"){
   const path=String(args?.path);if(path.endsWith(".excalidraw")&&!held){held=true;return new Promise(resolve=>{release=resolve;});}
   return{path,name:path.split("/").pop(),...(path.endsWith(".png")?{image:"data:image/png;base64,YQ=="}:{})};
  }
  return null;
 });
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();
 try{
  document.querySelector<HTMLButtonElement>('[aria-label="Draw on a canvas"]')!.click();await flush();change({text:scene,empty:false});
  const note=document.querySelector<HTMLInputElement>('.inline-sketch input')!;note.value="First note";note.dispatchEvent(new Event("input"));
  document.querySelector<HTMLButtonElement>('.inline-sketch .primary')!.click();await flush();expect(held).toBe(true);
  note.value="Revised note";note.dispatchEvent(new Event("input"));release({path:"/tmp/Sketch-1.excalidraw",name:"Sketch-1.excalidraw"});await flush();
  document.querySelector<HTMLButtonElement>('.inline-sketch .primary')!.click();await flush();
  expect(saves).toBe(2);expect(at.messageFor(p.id,"").message).toContain("![Revised note]");
 }finally{at.resetAttachments();}
});

it("adds a snapshot of the sketch to the Library under its name, attaching nothing",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");
 const scene=JSON.stringify({type:"excalidraw",elements:[{id:"stroke"}],files:{}});let change:(value:{text:string;empty:boolean})=>void=()=>{};
 at.useCanvasAdapter(async()=>({mount:(_host,_initial,onChange)=>{change=onChange;return{destroy:vi.fn(),toScene:()=>scene,toPng:async()=>new Blob(["picture"])};},preview:async()=>new Blob(["picture"])}));
 let fail=true;
 call.mockImplementation(async(cmd:string)=>{
  if(cmd!=="library_add")return null;
  if(fail)throw{kind:"invalid",message:"The disk is full."};
  return{id:"01K",kind:"file",title:"Move example.com.png"};
 });
 call.mockClear();
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();
 const said=()=>document.querySelector(".toast")?.textContent;
 try{
  document.querySelector<HTMLButtonElement>('[aria-label="Draw on a canvas"]')!.click();await flush();change({text:scene,empty:false});
  const note=document.querySelector<HTMLInputElement>('.inline-sketch input')!;note.value="Move example.com";note.dispatchEvent(new Event("input"));
  const press=async()=>{document.querySelector<HTMLButtonElement>('[aria-label="Add snapshot to library"]')!.click();await flush();};
  await press();expect(said()).toContain("The disk is full.");
  fail=false;draw();await press();
  const added=call.mock.calls.filter(([cmd])=>cmd==="library_add");
  expect(added).toHaveLength(2);
  expect(added[1][1]).toEqual({id:"p",item:{kind:"file",title:"Move example.com.png",mime:"image/png",data:"cGljdHVyZQ=="}});
  expect(document.querySelector(".inline-sketch")).not.toBeNull();
  expect(call.mock.calls.some(([cmd])=>cmd==="chat_attach"||cmd==="drawing_save")).toBe(false);
 }finally{at.resetAttachments();}
});

it("retries only the editable half when the picture attached and the sketch file didn't",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const scene=JSON.stringify({type:"excalidraw",elements:[{id:"stroke"}],files:{}});let change:(value:{text:string;empty:boolean})=>void=()=>{};
 at.useCanvasAdapter(async()=>({mount:(_host,_initial,onChange)=>{change=onChange;return{destroy:vi.fn(),toScene:()=>scene,toPng:async()=>new Blob(["picture"])};},preview:async()=>new Blob(["picture"])}));
 const attached:string[]=[];let failOnce=true;
 call.mockImplementation(async(cmd:string,args?:Record<string,unknown>)=>{
  if(cmd==="drawing_save")return "/tmp/Sketch-1.png";
  if(cmd==="sketch_draft")return null;
  if(cmd==="chat_attach"){
   const path=String(args?.path);attached.push(path);
   if(path.endsWith(".excalidraw")&&failOnce){failOnce=false;throw{kind:"unreachable",message:"Couldn't reach imac."};}
   return{path,name:path.split("/").pop(),...(path.endsWith(".png")?{image:"data:image/png;base64,YQ=="}:{})};
  }
  return null;
 });
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();
 try{
  document.querySelector<HTMLButtonElement>('[aria-label="Draw on a canvas"]')!.click();await flush();change({text:scene,empty:false});
  document.querySelector<HTMLButtonElement>('.inline-sketch .primary')!.click();await flush();
  document.querySelector<HTMLButtonElement>('.inline-sketch .primary')!.click();await flush();
  expect(attached).toEqual(["/tmp/Sketch-1.png","/tmp/Sketch-1.excalidraw","/tmp/Sketch-1.excalidraw"]);
  expect(at.messageFor(p.id,"").message).toContain("Sketch-1");
 }finally{at.resetAttachments();}
});

it("keeps sketch attachment host-only without describing a guest as stopped",async()=>{
 const at=await import("./attachments");app.state.role="guest";call.mockClear();
 try{
  await at.draw(p as never);await flush();
  expect(call.mock.calls.some(([cmd])=>cmd==="sketch_draft")).toBe(false);
  expect(at.attachmentNote(p as never)?.textContent).toContain("Only the project owner can attach sketches.");
 }finally{app.state.role="host";at.resetAttachments();}
});

it("opens a picture to annotate on the canvas, in place of a blank sketch",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const seed=JSON.stringify({type:"excalidraw",elements:[{id:"picture",type:"image"}],files:{}});const initial:(string|null)[]=[];
 at.useCanvasAdapter(async()=>({mount:(_host,first)=>{initial.push(first);return{destroy:vi.fn(),toScene:()=>seed,toPng:async()=>new Blob(["picture"])};},preview:async()=>new Blob(["picture"])}));
 call.mockImplementation(async(cmd:string)=>cmd==="sketch_draft"?null:null);
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();
 try{
  await at.draw(p as never,seed);await flush();
  expect(initial).toEqual([seed]);
  expect(document.querySelector<HTMLButtonElement>('.inline-sketch .primary')!.disabled).toBe(false);
  expect(document.querySelector('.inline-sketch [role="status"]')!.textContent).not.toContain("reopened");
 }finally{at.resetAttachments();}
});

it("keeps a sketch already in progress instead of replacing it with a picture to annotate",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const saved=JSON.stringify({type:"excalidraw",elements:[{id:"stroke"}],files:{}});const initial:(string|null)[]=[];
 at.useCanvasAdapter(async()=>({mount:(_host,first)=>{initial.push(first);return{destroy:vi.fn(),toScene:()=>saved,toPng:async()=>new Blob(["picture"])};},preview:async()=>new Blob(["picture"])}));
 call.mockImplementation(async(cmd:string)=>cmd==="sketch_draft"?{scene:saved,note:"half done"}:null);
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();
 try{
  await at.draw(p as never,JSON.stringify({type:"excalidraw",elements:[{id:"picture"}],files:{}}));await flush();
  expect(initial).toEqual([saved]);
  expect(at.attachmentNote(p as never)?.textContent).toContain("Attach the sketch you started first, or clear it and its note");
 }finally{at.resetAttachments();}
});

it("keeps a saved sketch it couldn't read rather than annotating over it",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const initial:(string|null)[]=[];
 at.useCanvasAdapter(async()=>({mount:(_host,first)=>{initial.push(first);return{destroy:vi.fn(),toScene:()=>"{}",toPng:async()=>new Blob(["picture"])};},preview:async()=>new Blob(["picture"])}));
 call.mockImplementation(async(cmd:string)=>{if(cmd==="sketch_draft")throw{kind:"io",message:"disk"};return null;});
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();
 try{
  expect(await at.draw(p as never,JSON.stringify({type:"excalidraw",elements:[{id:"picture"}],files:{}}))).toBe(false);await flush();
  expect(initial).toEqual([]);
  expect(at.attachmentNote(p as never)?.textContent).toContain("Attach the sketch you started first, or clear it and its note");
 }finally{at.resetAttachments();}
});

it("replaces an empty sketch left open with the picture to annotate",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const seed=JSON.stringify({type:"excalidraw",elements:[{id:"picture",type:"image"}],files:{}});const initial:(string|null)[]=[];
 at.useCanvasAdapter(async()=>({mount:(_host,first)=>{initial.push(first);return{destroy:vi.fn(),toScene:()=>first??"{}",toPng:async()=>new Blob(["picture"])};},preview:async()=>new Blob(["picture"])}));
 call.mockImplementation(async()=>null);
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();
 try{
  await at.draw(p as never);await flush();
  expect(await at.draw(p as never,seed)).toBe(true);await flush();
  expect(initial).toEqual([null,seed]);
  expect(at.attachmentNote(p as never)).toBeNull();
 }finally{at.resetAttachments();}
});

it("keeps a saved draft that has only a note rather than annotating over it",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const blank=JSON.stringify({type:"excalidraw",elements:[],files:{}});const initial:(string|null)[]=[];
 at.useCanvasAdapter(async()=>({mount:(_host,first)=>{initial.push(first);return{destroy:vi.fn(),toScene:()=>first??blank,toPng:async()=>new Blob(["picture"])};},preview:async()=>new Blob(["picture"])}));
 call.mockImplementation(async(cmd:string)=>cmd==="sketch_draft"?{scene:blank,note:"Move the logo left"}:null);
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();
 try{
  expect(await at.draw(p as never,JSON.stringify({type:"excalidraw",elements:[{id:"picture"}],files:{}}))).toBe(false);await flush();
  expect(initial).toEqual([blank]);
  expect(document.querySelector<HTMLInputElement>('.inline-sketch input')!.value).toBe("Move the logo left");
 }finally{at.resetAttachments();}
});

it("replaces a sketch whose canvas couldn't open with the picture to annotate",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const seed=JSON.stringify({type:"excalidraw",elements:[{id:"picture",type:"image"}],files:{}});const initial:(string|null)[]=[];let broken=true;
 at.useCanvasAdapter(async()=>{if(broken)throw new Error("no canvas");return{mount:(_host,first)=>{initial.push(first);return{destroy:vi.fn(),toScene:()=>first??"{}",toPng:async()=>new Blob(["picture"])};},preview:async()=>new Blob(["picture"])};});
 call.mockImplementation(async()=>null);
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();
 try{
  await at.draw(p as never);await flush();
  expect(document.querySelector('.inline-sketch')?.textContent).toContain("Couldn't open the saved sketch");
  broken=false;
  expect(await at.draw(p as never,seed)).toBe(true);await flush();
  expect(initial).toEqual([seed]);
 }finally{at.resetAttachments();}
});

it("sends a sketch's id with the message, also when Help takes a message with no words",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {chat}=await import("../chat");const {observeStop}=await import("../stopSignal");observeStop(false);
 const scene=JSON.stringify({type:"excalidraw",elements:[{id:"stroke"}],files:{}});let change:(value:{text:string;empty:boolean})=>void=()=>{};
 at.useCanvasAdapter(async()=>({mount:(_host,_initial,onChange)=>{change=onChange;return{destroy:vi.fn(),toScene:()=>scene,toPng:async()=>new Blob(["picture"])};},preview:async()=>new Blob(["picture"])}));
 const id="01JF0000000000000000000000";
 call.mockImplementation(async(cmd:string,args?:Record<string,unknown>)=>{
  if(cmd==="drawing_save")return `/store/sketches/Sketch-${id}.png`;
  if(cmd==="sketch_draft")return null;
  if(cmd==="chat_attach"){const path=String(args?.path);return{path,name:path.split("/").pop(),...(path.endsWith(".png")?{image:"data:image/png;base64,YQ=="}:{})};}
  if(cmd==="chat_send")return{type:"sent",id:"m1",at:Date.now(),text:args!.text,to:"p",label:"AD"};
  return null;
 });
 // Help has just said "How can I help?", so a message without a leading @name goes to Help.
 chat.threads.set("p",[{type:"bot",id:"h1",at:1,alias:"help",role:"me",from:"me",text:"@help"},{type:"bot",id:"h1",at:2,alias:"help",role:"bot",from:"help",text:"How can I help?"}] as never);
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();
 try{
  document.querySelector<HTMLButtonElement>('[aria-label="Draw on a canvas"]')!.click();await flush();change({text:scene,empty:false});
  document.querySelector<HTMLButtonElement>('.inline-sketch .primary')!.click();await flush();
  document.querySelector<HTMLButtonElement>(".vc-send")!.click();await flush();
  const sent=call.mock.calls.filter(([c])=>c==="chat_send").map(([,a])=>a as Record<string,unknown>);
  expect(sent).toHaveLength(1);
  expect(String(sent[0].text)).toMatch(/^@help Attached:/);
  expect(sent[0].sketches).toEqual([id]);
 }finally{at.resetAttachments();chat.threads.delete("p");}
});

it("opens an attached sketch again with its drawing and note, and attaches the new version in its place",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const scene=(id:string)=>JSON.stringify({type:"excalidraw",elements:[{id}],files:{}});const initial:(string|null)[]=[];
 const ids=["01JF0000000000000000000001","01JF0000000000000000000002"];let saves=0;let drawn=scene("first");let change:(value:{text:string;empty:boolean})=>void=()=>{};
 at.useCanvasAdapter(async()=>({mount:(_host,start,onChange)=>{initial.push(start);change=onChange;return{destroy:vi.fn(),toScene:()=>drawn,toPng:async()=>new Blob(["picture"])};},preview:async()=>new Blob(["picture"])}));
 call.mockImplementation(async(cmd:string,args?:Record<string,unknown>)=>{
  if(cmd==="drawing_save")return `/store/sketches/Sketch-${ids[saves++]}.png`;
  if(cmd==="sketch_scene")return scene("first");
  // Another Mac's copies: each file gets a name of its own, with the sketch's inside it.
  if(cmd==="chat_attach"){const name=String(args?.path).split("/").pop()!;return{path:`/tmp/yoke-attach-01JF000000000000000000000${name.endsWith(".png")?"A":"B"}-${name}`,name,...(name.endsWith(".png")?{thumb:"data:image/png;base64,YQ==",image:"data:image/png;base64,YQ=="}:{})};}
  return null;
 });
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();
 const attach=async()=>{document.querySelector<HTMLButtonElement>('.inline-sketch .primary')!.click();await flush();};
 const paths=()=>at.messageFor("p","").sent.map(f=>f.path!.split("-").slice(3).join("-"));
 try{
  await at.draw(p as never);await flush();change({text:drawn,empty:false});
  document.querySelector<HTMLInputElement>('.inline-sketch input')!.value="Make it blue";await attach();
  expect(paths()).toEqual([`Sketch-${ids[0]}.png`,`Sketch-${ids[0]}.excalidraw`]);
  document.querySelector<HTMLButtonElement>(".attach-open")!.click();
  document.querySelector<HTMLButtonElement>(".viewer-edit")!.click();await flush();
  expect(call).toHaveBeenCalledWith("sketch_scene",{id:"p",sketch:ids[0]});
  expect(document.querySelector(".image-scrim")).toBeNull();
  expect(initial).toEqual([null,scene("first")]);
  expect(document.querySelector<HTMLInputElement>('.inline-sketch input')!.value).toBe("Make it blue");
  drawn=scene("second");change({text:drawn,empty:false});await attach();
  expect(paths()).toEqual([`Sketch-${ids[1]}.png`,`Sketch-${ids[1]}.excalidraw`]);
 }finally{at.resetAttachments();document.querySelector(".image-scrim")?.remove();}
});

it("keeps an edited sketch's place before a later screenshot",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const scene=JSON.stringify({type:"excalidraw",elements:[{id:"stroke"}],files:{}});const ids=["01JF0000000000000000000001","01JF0000000000000000000002"];let saves=0;
 at.useCanvasAdapter(async()=>({mount:()=>({destroy:vi.fn(),toScene:()=>scene,toPng:async()=>new Blob(["picture"])}),preview:async()=>new Blob(["picture"])}));
 call.mockImplementation(async(cmd:string,args?:Record<string,unknown>)=>{
  if(cmd==="drawing_save")return `/store/sketches/Sketch-${ids[saves++]}.png`;
  if(cmd==="sketch_scene")return scene;
  if(cmd==="screenshot_take")return"/tmp/Shot-1.png";
  if(cmd==="chat_attach")return{path:args?.path,name:String(args?.path).split("/").pop()};
  return null;
 });
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();
 const attach=async()=>{document.querySelector<HTMLButtonElement>('.inline-sketch .primary')!.click();await flush();};
 const names=()=>at.messageFor("p","").sent.map(f=>f.path!.split("/").pop());
 try{
  await at.draw(p as never,scene);await flush();await attach();
  await at.screenshot(p as never);await flush();
  expect(names()).toEqual([`Sketch-${ids[0]}.png`,`Sketch-${ids[0]}.excalidraw`,"Shot-1.png"]);
  await at.editSketch(p as never,ids[0],"Sketch feedback");await flush();await attach();
  expect(names()).toEqual([`Sketch-${ids[1]}.png`,`Sketch-${ids[1]}.excalidraw`,"Shot-1.png"]);
 }finally{at.resetAttachments();}
});

it("asks to attach the sketch under way, or clear it and its note, before editing another",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const blank=JSON.stringify({type:"excalidraw",elements:[],files:{}});
 at.useCanvasAdapter(async()=>({mount:()=>({destroy:vi.fn(),toScene:()=>blank,toPng:async()=>new Blob(["picture"])}),preview:async()=>new Blob(["picture"])}));
 // Cleared, but its note is still there.
 call.mockImplementation(async(cmd:string)=>cmd==="sketch_draft"?{scene:blank,note:"half done"}:cmd==="sketch_scene"?blank:null);
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();
 try{
  await at.editSketch(p as never,"01JF0000000000000000000001","Sketch feedback");await flush();
  expect(at.attachmentNote(p as never)?.textContent).toBe("Attach the sketch you started first, or clear it and its note, then edit this one.");
 }finally{at.resetAttachments();}
});

it("says why an attached sketch can't be opened",async()=>{
 const at=await import("./attachments");
 call.mockImplementation(async(cmd:string)=>{if(cmd==="sketch_scene")throw{kind:"invalid",message:"its drawing isn't on this Mac."};return null;});
 try{
  await at.editSketch(p as never,"01JF0000000000000000000001","Sketch feedback");
  expect(at.attachmentNote(p as never)?.textContent).toBe("Couldn't open that sketch: its drawing isn't on this Mac.");
 }finally{at.resetAttachments();}
});
