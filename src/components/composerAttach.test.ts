// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    const counted: string[] = [];
    (await import("../called")).onUsed((f) => counted.push(f));
    send().click();
    await flush();
    expect(call).toHaveBeenCalledWith("chat_send", expect.objectContaining({ id: "p", text: "Attached:\n- /Users/me/shot.png" }));
    expect(counted).toEqual(["message_sent"]);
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

  it.each(["owner", "collaborator"])("send an invited %s's picked picture inside the message, as a pasted one goes", async (access) => {
    Object.assign(app.state, { role: "guest", joined: [{ room: "p", name: "Sam", access }] });
    const usual = call.getMockImplementation()!;
    call.mockImplementation(async (cmd, a) => (cmd === "chat_attach" ? { path: a!.path, name: "shot.png", thumb: "data:image/png;base64,AAAA", image: "data:image/png;base64,BBBB" } : usual(cmd, a)));
    try {
      const { composer } = await import("./composer");
      const draw = () => document.body.replaceChildren(composer(p as never));
      app.render.mockImplementation(draw);
      draw();
      open.mockResolvedValue(["/Users/me/shot.png"]);
      document.querySelector<HTMLButtonElement>('[aria-label="Attach a file"]')!.click();
      await flush();
      expect(document.querySelector(".attach-strip img.attach-thumb")).not.toBeNull();
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      await flush();
      const sent = call.mock.calls.filter(([cmd]) => cmd === "chat_send").at(-1)![1]!;
      // The picture itself, and no path on this Mac that the host's agents couldn't read.
      expect(sent.text).toBe("![shot.png](data:image/png;base64,BBBB)");
      expect(sent).not.toHaveProperty("files");
      expect(document.querySelector(".attach-strip")).toBeNull();
    } finally {
      call.mockImplementation(usual);
      Object.assign(app.state, { role: "host", joined: [] });
    }
  });

  it.each([
    ["success", false, 1, true],
    ["failure", false, 1, true],
    ["success", true, 2, false],
    ["failure", true, 1, true],
  ] as const)("a later file after %s needs its own Send (pressed: %s)", async (outcome, pressAgain, sends, kept) => {
    const { observeStop } = await import("../stopSignal");
    observeStop(false);
    const usual = call.getMockImplementation()!;
    let settle = () => {};
    let held = false;
    call.mockClear();
    call.mockImplementation(async (cmd, args) => {
      if (cmd === "chat_send" && !held) {
        held = true;
        return new Promise((resolve, reject) => {
          settle = () => outcome === "success"
            ? resolve({ type: "sent", id: "m-double", at: Date.now(), text: args!.text, to: "p", label: "AD" })
            : reject({ kind: "send", message: "offline" });
        });
      }
      return usual(cmd, args);
    });
    try {
      const { composer } = await import("./composer");
      const draw = () => document.body.replaceChildren(composer(p as never));
      app.render.mockImplementation(draw);
      draw();
      const attach = async (name: string) => {
        open.mockResolvedValue([`/Users/me/${name}`]);
        document.querySelector<HTMLButtonElement>('[aria-label="Attach a file"]')!.click();
        await flush();
      };
      await attach("first.png");
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      await flush();
      expect(call.mock.calls.filter(([cmd]) => cmd === "chat_send")).toHaveLength(1);
      await attach("later.png");
      if (pressAgain) document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      settle();
      await flush();
      expect(call.mock.calls.filter(([cmd]) => cmd === "chat_send")).toHaveLength(sends);
      expect(document.querySelector('.attach-strip [aria-label="Remove later.png"]') !== null).toBe(kept);
    } finally {
      call.mockImplementation(usual);
    }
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

afterEach(()=>{const box=document.querySelector<HTMLTextAreaElement>(".vc-text");if(box){box.value="";box.dispatchEvent(new Event("input"));}});
/** A message half written in the box, which a sketch sent to the chat waits beside. */
const writing=()=>{const box=document.querySelector<HTMLTextAreaElement>(".vc-text")!;box.value="Look at this";box.dispatchEvent(new Event("input"));};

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
  const note=document.querySelector<HTMLInputElement>('.inline-sketch input[aria-label="Sketch note"]')!;note.value="First note";note.dispatchEvent(new Event("input"));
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
  const note=document.querySelector<HTMLInputElement>('[aria-label="Sketch note"]')!;note.value="Move example.com";note.dispatchEvent(new Event("input"));
  const press=async()=>{document.querySelector<HTMLButtonElement>('[aria-label="Add snapshot to library"]')!.click();await flush();};
  await press();expect(said()).toContain("The disk is full.");
  fail=false;draw();await press();
  const added=call.mock.calls.filter(([cmd])=>cmd==="library_add");
  expect(added).toHaveLength(2);
  expect(added[1][1]).toEqual({id:"p",item:{kind:"file",title:"Move example.com.png",mime:"image/png; yoke=sketch",data:"cGljdHVyZQ=="}});
  expect(document.querySelector(".inline-sketch")).not.toBeNull();
  expect(call.mock.calls.some(([cmd])=>cmd==="chat_attach"||cmd==="drawing_save")).toBe(false);
 }finally{at.resetAttachments();}
});

it("puts an attached sketch in the Library before its message is sent, and keeps it attached when that fails",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const scene=JSON.stringify({type:"excalidraw",elements:[{id:"stroke"}],files:{}});let change:(value:{text:string;empty:boolean})=>void=()=>{};
 at.useCanvasAdapter(async()=>({mount:(_host,_initial,onChange)=>{change=onChange;return{destroy:vi.fn(),toScene:()=>scene,toPng:async()=>new Blob(["picture"])};},preview:async()=>new Blob(["picture"])}));
 let saves=0;let fail=false;
 call.mockImplementation(async(cmd:string,args?:Record<string,unknown>)=>{
  if(cmd==="drawing_save")return `/tmp/Sketch-0${++saves}.png`;
  if(cmd==="chat_attach"){const path=String(args?.path);return{path,name:path.split("/").pop(),...(path.endsWith(".png")?{image:"data:image/png;base64,YQ=="}:{})};}
  if(cmd==="library_add_sketch"){if(fail)throw{kind:"io",message:"The disk is full."};return{id:"01K",kind:"file",title:String(args?.title)};}
  return null;
 });
 call.mockClear();
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();writing();
 const attachOne=async(words:string)=>{
  document.querySelector<HTMLButtonElement>('[aria-label="Draw on a canvas"]')!.click();await flush();change({text:scene,empty:false});
  const note=document.querySelector<HTMLInputElement>('.inline-sketch input[aria-label="Sketch note"]')!;note.value=words;note.dispatchEvent(new Event("input"));
  document.querySelector<HTMLButtonElement>('.inline-sketch .primary')!.click();await flush();
 };
 const kept=()=>call.mock.calls.filter(([cmd])=>cmd==="library_add_sketch").map(([,args])=>args);
 try{
  await attachOne("Move the logo");
  expect(kept()).toEqual([{id:"p",sketch:"01",title:"Move the logo"}]);
  expect(call.mock.calls.some(([cmd])=>cmd==="chat_send")).toBe(false);
  // The Library's copy, by the sketch's name: its message may list a copy on another Mac.
  const boxed=()=>[at.inMessageBox("p","/data/sketches/Sketch-01.png"),at.inMessageBox("p","/data/sketches/Sketch-02.png"),at.inMessageBox("q","/data/sketches/Sketch-01.png")];
  expect(boxed()).toEqual([true,false,false]);
  document.querySelector<HTMLButtonElement>('[aria-label="Remove Move the logo"]')!.click();
  expect(boxed()).toEqual([false,false,false]);
  fail=true;draw();await attachOne("Second look");
  expect(kept()).toHaveLength(2);
  expect(at.messageFor(p.id,"").message).toContain("![Second look]");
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
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();writing();
 try{
  document.querySelector<HTMLButtonElement>('[aria-label="Draw on a canvas"]')!.click();await flush();change({text:scene,empty:false});
  document.querySelector<HTMLButtonElement>('.inline-sketch .primary')!.click();await flush();
  document.querySelector<HTMLButtonElement>('.inline-sketch .primary')!.click();await flush();
  expect(attached).toEqual(["/tmp/Sketch-1.png","/tmp/Sketch-1.excalidraw","/tmp/Sketch-1.excalidraw"]);
  expect(at.messageFor(p.id,"").message).toContain("Sketch-1");
 }finally{at.resetAttachments();}
});

it("refuses a Viewer's sketch without describing them as stopped",async()=>{
 const at=await import("./attachments");Object.assign(app.state,{role:"guest",joined:[{room:"p",name:"Sam",access:"viewer"}]});call.mockClear();
 try{
  await at.draw(p as never);await flush();
  expect(call.mock.calls.some(([cmd])=>cmd==="sketch_draft")).toBe(false);
  expect(at.attachmentNote(p as never)?.textContent).toBe("Viewers can't attach sketches.");
 }finally{Object.assign(app.state,{role:"host",joined:undefined});at.resetAttachments();}
});

it("tells an invited person when a picked file isn't a picture or a message already carries five pictures",async()=>{
 const at=await import("./attachments");const small=(c:string)=>`data:image/png;base64,${c.repeat(1024)}`;
 const pictures:Record<string,string|undefined>={"/c.tiff":undefined};
 for(const n of [1,2,3,4,5,6])pictures[`/${n}.png`]=small(String(n));
 call.mockImplementation(async(cmd:string,args?:Record<string,unknown>)=>cmd==="chat_attach"?{path:args?.path,name:String(args?.path).slice(1),image:pictures[String(args?.path)]}:null);
 Object.assign(app.state,{role:"guest",joined:[{room:"p",name:"Sam",access:"owner"}]});
 try{
  open.mockResolvedValue(["/c.tiff"]);await at.attachFile(p as never);
  expect(at.attachmentNote(p as never)?.textContent).toBe("Couldn't attach that: Only pictures can be attached in a project you joined.");
  // Picked pictures share one room message with pasted ones, five at most.
  open.mockResolvedValue(["/1.png","/2.png","/3.png","/4.png","/5.png","/6.png"]);await at.attachFile(p as never);
  expect(at.messageFor(p.id,"").sent.map(f=>f.name)).toEqual(["1.png","2.png","3.png","4.png","5.png"]);
  expect(at.attachmentNote(p as never)?.textContent).toBe("Couldn't attach that: A message can carry 5 pictures. Send the rest in another message.");
 }finally{Object.assign(app.state,{role:"host",joined:undefined});at.resetAttachments();}
});

it("attaches an invited person's sketch as its picture alone, inside the message",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const scene=JSON.stringify({type:"excalidraw",elements:[{id:"stroke"}],files:{}});let change:(value:{text:string;empty:boolean})=>void=()=>{};
 at.useCanvasAdapter(async()=>({mount:(_host,_initial,onChange)=>{change=onChange;return{destroy:vi.fn(),toScene:()=>scene,toPng:async()=>new Blob(["picture"])};},preview:async()=>new Blob(["picture"])}));
 const attached:string[]=[];
 call.mockImplementation(async(cmd:string,args?:Record<string,unknown>)=>{
  if(cmd==="drawing_save")return "/tmp/Sketch-1.png";
  if(cmd==="sketch_draft")return null;
  if(cmd==="chat_attach"){const path=String(args?.path);attached.push(path);return{path,name:path.split("/").pop(),image:"data:image/png;base64,CCCC"};}
  return null;
 });
 const counted:string[]=[];(await import("../called")).onUsed((f)=>counted.push(f));
 Object.assign(app.state,{role:"guest",joined:[{room:"p",name:"Sam",access:"collaborator"}]});
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();writing();
 try{
  document.querySelector<HTMLButtonElement>('[aria-label="Draw on a canvas"]')!.click();await flush();change({text:scene,empty:false});
  document.querySelector<HTMLButtonElement>('.inline-sketch .primary')!.click();await flush();
  expect(attached).toEqual(["/tmp/Sketch-1.png"]);
  expect(at.messageFor(p.id,"").sent.map(f=>f.path)).toEqual([undefined]);
  expect(counted).toEqual(["sketch_attached"]);
  expect(at.messageFor(p.id,"").message).toBe("![Sketch feedback](data:image/png;base64,CCCC)");
  expect(call.mock.calls.some(([cmd])=>String(cmd).startsWith("library_"))).toBe(false);
 }finally{Object.assign(app.state,{role:"host",joined:undefined});at.resetAttachments();}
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

it("moved to a thread, a sketch doesn't show an error that was there before it",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const seed=JSON.stringify({type:"excalidraw",elements:[{id:"picture"}],files:{}});
 at.useCanvasAdapter(async()=>({mount:()=>({destroy:vi.fn(),toScene:()=>seed,toPng:async()=>new Blob(["picture"])}),preview:async()=>new Blob(["picture"])}));
 call.mockImplementation(async(cmd:string)=>{if(cmd==="screenshot_access")return"granted";if(cmd==="screenshot_take")throw{kind:"failed",message:"no screen"};return null;});
 let thread:string|undefined="t1";
 const draw=()=>document.body.replaceChildren(composer(p as never,thread));app.render.mockImplementation(draw);draw();await flush();
 try{
  document.querySelector<HTMLButtonElement>('[aria-label="Take a screenshot"]')!.click();await flush();draw();
  expect(document.querySelector(".attach-note.error")!.textContent).toContain("Couldn't take a screenshot");
  thread=undefined;draw();await flush();
  expect(await at.draw(p as never,seed)).toBe(true);await flush();
  at.moveSketch("p","t1");thread="t1";draw();await flush();
  expect(document.querySelector(".inline-sketch > .sketch-problem")!.textContent).toBe("");
 }finally{at.resetAttachments();thread=undefined;draw();}
});

it("keeps a sketch already in progress instead of replacing it with a picture to annotate",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const saved=JSON.stringify({type:"excalidraw",elements:[{id:"stroke"}],files:{}});const initial:(string|null)[]=[];
 at.useCanvasAdapter(async()=>({mount:(_host,first)=>{initial.push(first);return{destroy:vi.fn(),toScene:()=>saved,toPng:async()=>new Blob(["picture"])};},preview:async()=>new Blob(["picture"])}));
 call.mockImplementation(async(cmd:string)=>cmd==="sketch_draft"?{scene:saved,note:"half done"}:null);
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();
 try{
  await at.draw(p as never,JSON.stringify({type:"excalidraw",elements:[{id:"picture"}],files:{}}));await flush();
  // The sketch covers the note above the message box, so it says it too.
  expect(document.querySelector(".inline-sketch.expanded > .sketch-problem")!.textContent).toContain("the sketch you started first");
  expect(initial).toEqual([saved]);
  expect(at.attachmentNote(p as never)?.textContent).toContain("Send the sketch you started first, or clear it, its name and its note");
 }finally{at.resetAttachments();}
});

it("annotates the picture without the old refusal once the sketch in the way is discarded",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const saved=JSON.stringify({type:"excalidraw",elements:[{id:"stroke"}],files:{}});const picture=JSON.stringify({type:"excalidraw",elements:[{id:"picture"}],files:{}});
 let disk:unknown={scene:saved,note:"half done"};
 at.useCanvasAdapter(async()=>({mount:(_host,first)=>({destroy:vi.fn(),toScene:()=>first??saved,toPng:async()=>new Blob(["picture"])}),preview:async()=>new Blob(["picture"])}));
 call.mockImplementation(async(cmd:string,args?:Record<string,unknown>)=>{if(cmd!=="sketch_draft")return null;if(args?.clear)disk=null;return disk;});
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();
 const problem=()=>document.querySelector(".inline-sketch > .sketch-problem")!.textContent;
 try{
  expect(await at.draw(p as never,picture)).toBe(false);await flush();expect(problem()).toContain("the sketch you started first");
  document.querySelector<HTMLButtonElement>(".sketch-discard")!.click();
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(b=>b.textContent==="Discard sketch")!.click();await flush();
  expect(document.querySelector(".inline-sketch")).toBeNull();
  expect(await at.draw(p as never,picture)).toBe(true);await flush();
  expect(problem()).toBe("");expect(at.attachmentNote(p as never)).toBeNull();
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
  // The sketch covers the note above the message box, so it says it too.
  expect(document.querySelector(".inline-sketch.expanded > .sketch-problem")!.textContent).toContain("the sketch you started first");
  expect(initial).toEqual([]);
  expect(at.attachmentNote(p as never)?.textContent).toContain("Send the sketch you started first, or clear it, its name and its note");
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
  expect(document.querySelector<HTMLInputElement>('.inline-sketch input[aria-label="Sketch note"]')!.value).toBe("Move the logo left");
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
  const sent=call.mock.calls.filter(([c])=>c==="chat_send").map(([,a])=>a as Record<string,unknown>);
  expect(sent).toHaveLength(1);
  expect(String(sent[0].text)).toMatch(/^@help Attached:/);
  expect(sent[0].sketches).toEqual([id]);
 }finally{at.resetAttachments();chat.threads.delete("p");}
});

it("names an attached sketch for the name in its title, before its note",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const scene=JSON.stringify({type:"excalidraw",elements:[{id:"stroke"}],files:{}});let change:(value:{text:string;empty:boolean})=>void=()=>{};
 at.useCanvasAdapter(async()=>({mount:(_host,_initial,onChange)=>{change=onChange;return{destroy:vi.fn(),toScene:()=>scene,toPng:async()=>new Blob(["picture"])};},preview:async()=>new Blob(["picture"])}));
 call.mockImplementation(async(cmd:string,args?:Record<string,unknown>)=>{
  if(cmd==="drawing_save")return "/tmp/Sketch-1.png";
  if(cmd==="sketch_draft")return null;
  if(cmd==="chat_attach"){const path=String(args?.path);return{path,name:path.split("/").pop(),...(path.endsWith(".png")?{image:"data:image/png;base64,YQ=="}:{})};}
  return null;
 });
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();writing();
 try{
  document.querySelector<HTMLButtonElement>('[aria-label="Draw on a canvas"]')!.click();await flush();change({text:scene,empty:false});
  const field=(label:string)=>document.querySelector<HTMLInputElement>(`.inline-sketch input[aria-label="${label}"]`)!;
  field("Sketch note").value="Move the heading";field("Sketch note").dispatchEvent(new Event("input"));
  field("Sketch name").value="Wider header";field("Sketch name").dispatchEvent(new Event("input"));
  document.querySelector<HTMLButtonElement>('.inline-sketch .primary')!.click();await flush();
  expect(at.messageFor(p.id,"").message).toContain("![Wider header]");
 }finally{at.resetAttachments();}
});

it("keeps a saved draft that has only a name rather than annotating over it",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const blank=JSON.stringify({type:"excalidraw",elements:[],files:{}});const initial:(string|null)[]=[];
 at.useCanvasAdapter(async()=>({mount:(_host,first)=>{initial.push(first);return{destroy:vi.fn(),toScene:()=>first??blank,toPng:async()=>new Blob(["picture"])};},preview:async()=>new Blob(["picture"])}));
 call.mockImplementation(async(cmd:string)=>cmd==="sketch_draft"?{scene:blank,note:"",name:"Wider header"}:null);
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();
 try{
  expect(await at.draw(p as never,JSON.stringify({type:"excalidraw",elements:[{id:"picture"}],files:{}}))).toBe(false);await flush();
  expect(initial).toEqual([blank]);
  expect(document.querySelector<HTMLInputElement>('.inline-sketch input[aria-label="Sketch name"]')!.value).toBe("Wider header");
 }finally{at.resetAttachments();}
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
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();writing();
 const attach=async()=>{document.querySelector<HTMLButtonElement>('.inline-sketch .primary')!.click();await flush();};
 const paths=()=>at.messageFor("p","").sent.map(f=>f.path!.split("-").slice(3).join("-"));
 try{
  await at.draw(p as never);await flush();change({text:drawn,empty:false});
  document.querySelector<HTMLInputElement>('.inline-sketch input[aria-label="Sketch note"]')!.value="Make it blue";await attach();
  expect(paths()).toEqual([`Sketch-${ids[0]}.png`,`Sketch-${ids[0]}.excalidraw`]);
  document.querySelector<HTMLButtonElement>(".attach-open")!.click();
  document.querySelector<HTMLButtonElement>(".viewer-edit")!.click();await flush();
  expect(call).toHaveBeenCalledWith("sketch_scene",{id:"p",sketch:ids[0]});
  expect(document.querySelector(".image-scrim")).toBeNull();
  expect(initial).toEqual([null,scene("first")]);
  expect(document.querySelector<HTMLInputElement>('.inline-sketch input[aria-label="Sketch note"]')!.value).toBe("Make it blue");
  drawn=scene("second");change({text:drawn,empty:false});await attach();
  expect(paths()).toEqual([`Sketch-${ids[1]}.png`,`Sketch-${ids[1]}.excalidraw`]);
 }finally{at.resetAttachments();document.querySelector(".image-scrim")?.remove();}
});

it("opens a named attached sketch again with the name and note it was attached with",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const scene=(id:string)=>JSON.stringify({type:"excalidraw",elements:[{id}],files:{}});
 at.useCanvasAdapter(async()=>({mount:(_host,start)=>({destroy:vi.fn(),toScene:()=>start??scene("none"),toPng:async()=>new Blob(["picture"])}),preview:async()=>new Blob(["picture"])}));
 const entry=(id:string,name:string,note:string,kind="attached")=>({id,name,note,kind,at:1,thumb:null});
 let listed:unknown[]=[];let removed:unknown[]=[];
 call.mockImplementation(async(cmd:string,args?:Record<string,unknown>)=>{
  if(cmd==="sketch_scene")return scene("first");
  if(cmd==="sketch_history")return listed;
  if(cmd==="sketch_history_removed")return removed;
  if(cmd==="sketch_history_scene")return scene(args?.entry==="mine"?"first":"other");
  return null;
 });
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();
 const mine=entry("mine","Wider header","Give it room");
 const other=entry("other","Wider header","Another drawing");
 const field=(label:string)=>document.querySelector<HTMLInputElement>(`.inline-sketch input[aria-label="${label}"]`)!.value;
 try{
  // The last is captioned in a sent message, which leaves its brackets out.
  const bracketed=entry("mine","Login [v2]","Give it room");
  for(const [kept,gone,title,name,note] of [[[other,mine],[],"Wider header","Wider header","Give it room"],[[other],[mine],"Wider header","Wider header","Give it room"],[[other],[],"Wider header","","Wider header"],[[bracketed],[],"Login  v2","Login [v2]","Give it room"]] as const){
   listed=[...kept];removed=[...gone];
   await at.editSketch(p as never,"01JF0000000000000000000001",title);await flush();
   expect([field("Sketch name"),field("Sketch note")]).toEqual([name,note]);
   at.resetAttachments();draw();
  }
 }finally{at.resetAttachments();}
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
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();writing();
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

it("asks to attach the sketch under way, or clear it, its name and its note, before editing another",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const blank=JSON.stringify({type:"excalidraw",elements:[],files:{}});
 at.useCanvasAdapter(async()=>({mount:()=>({destroy:vi.fn(),toScene:()=>blank,toPng:async()=>new Blob(["picture"])}),preview:async()=>new Blob(["picture"])}));
 // Cleared, but its note is still there.
 call.mockImplementation(async(cmd:string)=>cmd==="sketch_draft"?{scene:blank,note:"half done"}:cmd==="sketch_scene"?blank:null);
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();
 try{
  await at.editSketch(p as never,"01JF0000000000000000000001","Sketch feedback");await flush();
  expect(at.attachmentNote(p as never)?.textContent).toBe("Send the sketch you started first, or clear it, its name and its note, then edit this one.");
  expect(document.querySelector(".inline-sketch.expanded > .sketch-problem")?.textContent).toBe("Send the sketch you started first, or clear it, its name and its note, then edit this one.");
 }finally{at.resetAttachments();}
});

it("attaches a different sketch beside the one Edit sketch was pressed on, not in its place",async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const scene=(id:string)=>JSON.stringify({type:"excalidraw",elements:[{id}],files:{}});
 const ids=["01JF0000000000000000000001","01JF0000000000000000000002","01JF0000000000000000000003"];let saves=0;let saved:unknown=null;
 at.useCanvasAdapter(async()=>({mount:(_host,start)=>({destroy:vi.fn(),toScene:()=>start??scene("none"),toPng:async()=>new Blob(["picture"])}),preview:async()=>new Blob(["picture"])}));
 call.mockImplementation(async(cmd:string,args?:Record<string,unknown>)=>{
  if(cmd==="drawing_save")return `/store/sketches/Sketch-${ids[saves++]}.png`;
  if(cmd==="sketch_scene")return scene("first");
  if(cmd==="sketch_draft")return args?.draft||args?.clear?null:saved;
  if(cmd==="sketch_history")return[{id:"other",name:"Another one",kind:"draft",at:1,thumb:null}];
  if(cmd==="sketch_history_scene")return scene("other");
  if(cmd==="sketch_history_keep")return{id:"kept"};
  if(cmd==="chat_attach")return{path:args?.path,name:String(args?.path).split("/").pop()};
  return null;
 });
 const draw=()=>document.body.replaceChildren(composer(p as never));app.render.mockImplementation(draw);draw();writing();
 const attach=async()=>{document.querySelector<HTMLButtonElement>('.inline-sketch .primary')!.click();await flush();};
 const names=()=>at.messageFor("p","").sent.map(f=>f.path!.split("/").pop());
 try{
  await at.draw(p as never,scene("first"));await flush();await attach();
  // Opened from the history while the attached one was being edited.
  await at.editSketch(p as never,ids[0],"Sketch feedback");await flush();
  document.querySelector<HTMLButtonElement>(".sketch-history-item")!.click();await flush();
  expect(document.querySelector<HTMLInputElement>('.inline-sketch input[aria-label="Sketch note"]')!.value).toBe("Another one");
  await attach();
  expect(names()).toEqual([`Sketch-${ids[0]}.png`,`Sketch-${ids[0]}.excalidraw`,`Sketch-${ids[1]}.png`,`Sketch-${ids[1]}.excalidraw`]);
  // A draft saved earlier opens in place of the one to edit.
  saved={scene:scene("draft"),note:"half done"};
  await at.editSketch(p as never,ids[0],"Sketch feedback");await flush();
  expect(document.querySelector<HTMLInputElement>('.inline-sketch input[aria-label="Sketch note"]')!.value).toBe("half done");
  await attach();
  expect(names()).toEqual([`Sketch-${ids[0]}.png`,`Sketch-${ids[0]}.excalidraw`,`Sketch-${ids[1]}.png`,`Sketch-${ids[1]}.excalidraw`,`Sketch-${ids[2]}.png`,`Sketch-${ids[2]}.excalidraw`]);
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

it("a paste that began as the host's still settles when the window becomes a guest mid-attach",async()=>{
 const at=await import("./attachments");
 const png="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
 call.mockImplementation(async(cmd:string)=>{
  if(cmd==="drawing_save")return "/tmp/shot.png";
  // The host leaves and joins as a guest while this file is read.
  if(cmd==="chat_attach"){Object.assign(app.state,{role:"guest",joined:[{room:"p",name:"Sam",access:"owner"}]});return{path:"/tmp/shot.png",name:"shot.png",image:`data:image/png;base64,${png}`};}
  return null;
 });
 Object.assign(app.state,{role:"host",joined:undefined});
 try{
  const file=new File([Uint8Array.from(atob(png),(b)=>b.charCodeAt(0))],"shot.png");
  const settled=await Promise.race([at.attachPngFiles(p as never,[file]).then(()=>"settled"),new Promise((r)=>setTimeout(()=>r("stuck"),2000))]);
  expect(settled).toBe("settled");
  // Kept as a guest's picture, inside the message, with no error note.
  expect(at.messageFor(p.id,"").sent.map(f=>[f.name,f.path])).toEqual([["shot.png",undefined]]);
  expect(at.attachmentNote(p as never)).toBeNull();
 }finally{Object.assign(app.state,{role:"host",joined:undefined});at.resetAttachments();}
});

const sketchRig=async()=>{
 const {composer}=await import("./composer");const at=await import("./attachments");const {observeStop}=await import("../stopSignal");observeStop(false);
 const scene=JSON.stringify({type:"excalidraw",elements:[{id:"stroke"}],files:{}});const sent:Record<string,unknown>[]=[];let saves=0;
 at.useCanvasAdapter(async()=>({mount:()=>({destroy:vi.fn(),toScene:()=>scene,toPng:async()=>new Blob(["picture"])}),preview:async()=>new Blob(["picture"])}));
 call.mockImplementation(async(cmd:string,args?:Record<string,unknown>)=>{
  if(cmd==="drawing_save")return `/store/sketches/Sketch-01JF000000000000000000000${++saves}.png`;
  if(cmd==="chat_attach"){const path=String(args?.path);return{path,name:path.split("/").pop(),...(path.endsWith(".png")?{image:"data:image/png;base64,YQ=="}:{})};}
  if(cmd==="chat_send"){sent.push(args!);return{type:"sent",id:"m1",at:Date.now(),text:args!.text,to:"p",label:"AD"};}
  return null;
 });
 const {openThread}=await import("../threadOpen");
 // As the window does: the box is in the open thread, else the channel, and a notice outlives a draw.
 const draw=()=>document.body.replaceChildren(composer(p as never,openThread("p")?.root??""),...document.querySelectorAll(".toast"));app.render.mockImplementation(draw);
 const open=async(note:string,name="")=>{
  await at.draw(p as never,scene);await flush();
  for(const [label,words] of [["Sketch note",note],["Sketch name",name]]){const box=document.querySelector<HTMLInputElement>(`.inline-sketch input[aria-label="${label}"]`)!;box.value=words;box.dispatchEvent(new Event("input"));}
 };
 const press=async(words:string)=>{[...document.querySelectorAll<HTMLButtonElement>(".inline-sketch button")].find(b=>b.textContent===words)!.click();await flush();};
 const send=async(note:string,name="")=>{await open(note,name);await press("Send to chat");};
 return{at,draw,open,press,send,sent};
};

it("Send to chat sends the sketch with its note as the message",async()=>{
 const {at,draw,send,sent}=await sketchRig();draw();
 try{
  await send("Move the logo");
  expect(sent).toHaveLength(1);expect(String(sent[0].text)).toMatch(/^Move the logo\n\nAttached:/);
  expect(sent[0].sketches).toEqual(["01JF0000000000000000000001"]);
  expect(document.querySelector(".inline-sketch")).toBeNull();expect(at.messageFor("p","").sent).toEqual([]);
  expect(document.querySelector<HTMLTextAreaElement>(".vc-text")!.value).toBe("");
 }finally{at.resetAttachments();}
});

it("a named sketch goes to the chat with its note as the message and its name on the picture",async()=>{
 const {at,draw,send,sent}=await sketchRig();draw();
 try{
  await send("Move the logo","Wider header");
  expect(sent).toHaveLength(1);expect(String(sent[0].text)).toMatch(/^Move the logo\n\nAttached:/);expect(String(sent[0].text)).toContain("Wider header");
 }finally{at.resetAttachments();}
});

it("a sketch goes as a DM with its note as the words, and its name only when it has no note",async()=>{
 const dm=vi.fn(async(..._:unknown[])=>{});
 vi.resetModules();vi.doMock("../sketchDm",()=>({dmPeople:()=>[{id:"m1",name:"Ada"}],dmGroups:()=>[],sketchSender:()=>dm,sketchSent:vi.fn()}));
 const {at,draw,open,press}=await sketchRig();draw();
 try{
  for(const [note,name] of [["Move the logo","Wider header"],["","Wider header"],["",""]]){
   await open(note,name);await press("or Send as a DM");document.querySelector<HTMLInputElement>(".sketch-dm-person input")!.click();await press("Send DM");
   expect(document.querySelector(".inline-sketch")).toBeNull();
  }
  expect(dm.mock.calls.map(c=>c[1])).toEqual(["Move the logo","Wider header","Sketch feedback"]);
 }finally{vi.doUnmock("../sketchDm");vi.resetModules();at.resetAttachments();}
});

it("Send to chat never sends a message half written: the sketch waits with it, and a note says so",async()=>{
 const {at,draw,send,sent}=await sketchRig();draw();writing();
 try{
  await send("Move the logo");
  expect(sent).toEqual([]);expect(at.messageFor("p","").sent).toHaveLength(2);
  expect(document.querySelector<HTMLTextAreaElement>(".vc-text")!.value).toBe("Look at this");
  await send("And the title");expect(sent).toEqual([]);expect(at.messageFor("p","").sent).toHaveLength(4);
 }finally{at.resetAttachments();}
});

it("Send to chat leaves a file that was already attached for the person to send",async()=>{
 const {at,draw,send,sent}=await sketchRig();draw();
 try{
  open.mockResolvedValue(["/tmp/plan.pdf"]);await at.attachFile(p as never);await send("Move the logo");
  expect(sent).toEqual([]);expect(at.messageFor("p","").sent).toHaveLength(3);
 }finally{at.resetAttachments();}
});

it("with no message box on screen, as on the list of threads, the same canvas opens over the channel",async()=>{
 const {at,draw,send,sent}=await sketchRig();const {listThreads,threadsListed}=await import("../threadOpen");
 document.body.replaceChildren();listThreads("p");
 try{
  await send("From Threads");
  expect(threadsListed("p")).toBe(false);expect(sent).toHaveLength(1);
 }finally{at.resetAttachments();draw();}
});

it("Sketch on the list of threads stays open over the channel when the box was last in a thread, one under way included",async()=>{
 const {at,draw,sent}=await sketchRig();const {listThreads,setThread,placeOf}=await import("../threadOpen");
 const full=()=>document.querySelector(".composer-wrap .inline-sketch.expanded");
 draw();
 try{
  // An earlier failure in the channel's box isn't the new sketch's.
  const base=call.getMockImplementation()!;call.mockImplementation(async()=>{throw{kind:"invalid",message:"too big"};});
  open.mockResolvedValue(["/tmp/plan.pdf"]);await at.attachFile(p as never);expect(at.attachmentNote(p as never)).not.toBeNull();call.mockImplementation(base);
  for(const underWay of [false,true]){
   setThread("p","root");draw();await flush();expect(placeOf("p")).toBe("root");
   if(underWay){await at.draw(p as never);await flush();expect(full()).not.toBeNull();}
   listThreads("p");document.body.replaceChildren();
   await at.draw(p as never);await flush();await flush();
   expect(placeOf("p")).toBe("");expect(full()).not.toBeNull();expect(document.querySelector(".sketch-problem")?.textContent??"").toBe("");at.resetAttachments();
  }
  expect(sent).toEqual([]);
 }finally{at.resetAttachments();draw();}
});

it("Send to chat sends nothing when the box moved to a thread while the sketch was on its way",async()=>{
 const {at,draw,send,sent}=await sketchRig();const {setThread,resetThreads,parked}=await import("../threadOpen");
 const base=call.getMockImplementation()!;let go:()=>void=()=>{};
 call.mockImplementation(async(cmd:string,args?:Record<string,unknown>)=>{if(cmd==="chat_attach"&&String(args?.path).endsWith(".png"))await new Promise<void>(r=>{go=r;});return base(cmd,args);});
 draw();
 try{
  await send("Move the logo");
  setThread("p","root");draw();await flush();
  go();await flush();await flush();
  expect(sent).toEqual([]);expect(at.messageFor(parked("p",""),"").sent).toHaveLength(2);
  expect(document.querySelector(".toast")?.textContent).toContain("Your sketch is waiting in its message box.");
 }finally{at.resetAttachments();resetThreads();draw();await flush();}
});
