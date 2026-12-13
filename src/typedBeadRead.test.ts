// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
const app=vi.hoisted(()=>({call:vi.fn(),render:vi.fn(),refreshProject:vi.fn(),state:{projects:[],role:"host",mode:{kind:"view"},view:"chat"}}));
vi.mock("./app",()=>app);
beforeEach(()=>{app.call.mockReset();app.call.mockResolvedValue([]);app.render.mockClear();});
it("does not redraw for an unchanged periodic bead refresh",async()=>{
 const {loadBeadIds}=await import("./chat");
 await loadBeadIds("periodic-types");
 app.render.mockClear();
 await loadBeadIds("periodic-types");
 expect(app.render).not.toHaveBeenCalled();
});
it("does not let an unrelated view snapshot complete a post-reply verdict",async()=>{
 const {chat,noteBeads,loadBeadIds}=await import("./chat");
 noteBeads("verdict-types",[]);
 let give!:(value:unknown[])=>void;
 app.call.mockImplementation(()=>new Promise(resolve=>{give=resolve;}));
 const read=loadBeadIds("verdict-types",true);
 try {
  noteBeads("verdict-types",[]);
  expect(chat.beadReadPending.has("verdict-types")).toBe(true);
 } finally {give([]);await read;}
 expect(chat.beadReadPending.has("verdict-types")).toBe(false);
});
