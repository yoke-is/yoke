import { describe, expect, it } from "vitest";
import { parseMarkdown } from "./markdown";
import { hostOnlyPage, pageMedia, pageSummary, pageUrl } from "./pageMediaLogic";
import { taskMedia } from "./taskMediaLogic";
import { beadMentions } from "./thread";
const fence = (data: unknown) => "```preview\n" + JSON.stringify(data) + "\n```";
const block = (data: unknown) => parseMarkdown(fence(data))[0];
describe("page media references", () => {
  it("keeps explicit identity, revision and capture metadata without fetching", () => {
    const data = {url:"https://example.test/work",title:"A · Quiet",id:"landing",revision:"r3",capturedAt:"2026-12-13T12:00:00Z",snapshot:"data:image/png;base64,YQ=="};
    expect(pageMedia(block(data))).toEqual({kind:"page",id:"landing",src:data.url,alt:data.title,revision:"r3",capturedAt:"2026-12-13T12:00:00.000Z",snapshot:data.snapshot});
    expect(pageMedia(parseMarkdown("https://example.test/work")[0])).toBeNull();
    expect(pageMedia(parseMarkdown("```js\nalert(1)\n```")[0])).toBeNull();
  });
  it.each(["javascript:alert(1)","file:///tmp/index.html","data:text/html,hello","https://user:password@example.test/","http://tauri.localhost/","http://ipc.localhost/","http://yoke-preview.localhost/token"])("refuses unsafe URL %s", url => {
    expect(pageUrl(url)).toBeNull();expect(pageMedia(block({url}))).toBeNull();
  });
  it.each(["http://localhost:3000","http://127.1:4000","http://[::1]:8000","http://192.168.1.20","http://172.16.2.3","http://box.local","http://router.lan/","http://build.internal:8080","http://nas.home/","http://printer.home.arpa/","http://home.arpa/","http://intranet/","http://wiki./","http://100.64.0.1/","http://100.127.255.254:3000","http://[fd00::1]/","http://[fe80::1]/","http://[::ffff:10.0.0.1]/","http://0.0.0.0:8000"])("marks %s host-only for remote viewers", src => expect(hostOnlyPage(new URL(src).href)).toBe(true));
  it("does not mistake public names for private IPv6 addresses", () => expect(hostOnlyPage("https://fdesign.example/")).toBe(false));
  it.each(["https://example.com/","https://lan.example.com/","https://10.example.com/","https://127.foo.net/","https://100.64.example.com/","https://internal.example/","http://100.128.0.1/","http://100.63.255.255/","http://8.8.8.8/","http://[2001:db8::1]/"])("leaves public %s loadable for remote viewers", src => expect(hostOnlyPage(src)).toBe(false));
  it("deduplicates a capture and retains a newer revision", () => {
    const first = {url:"https://example.test/work",id:"landing",revision:"r1"};
    expect(taskMedia([],"task-1",[fence(first),fence(first),fence({...first,revision:"r2"})]).map(page => page.kind === "page" ? page.revision : "image")).toEqual(["r1","r2"]);
  });
  it("keeps snapshot bytes out of text-only snippets", () => {
    const text=fence({url:"https://example.test/work",title:"Review A",snapshot:"data:image/png;base64,YQ=="});
    expect(pageSummary(parseMarkdown(text)[0])).toBe("Review A: https://example.test/work");
    expect(JSON.stringify(beadMentions([{id:"m1",at:1,author:{id:"h",name:"Sam",role:"host"},text:"task-1\n\n"+text,label:"AD",to:"p",answered:true,replies:[]}], "task-1").map(mention=>mention.parts))).not.toContain("base64");
    expect(pageSummary(parseMarkdown("```preview\nnot JSON\n```")[0])).toBe("Page preview unavailable");
  });
});

it("rejects app protocol hosts with a DNS trailing dot",()=>{
 for(const host of ["tauri.localhost.","ipc.localhost.","yoke-preview.localhost.","tauri.localhost..","ipc.localhost..","yoke-preview.localhost.."])
   expect(pageUrl(`http://${host}/`)).toBeNull();
});
