// Exercise only the embedded host assets. This test intercepts every request,
// including Plow delivery and GitHub sync, before it reaches the network.
import assert from "node:assert/strict";
import { randomBytes, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { chromium, webkit } from "playwright-core";

const origin = "http://127.0.0.1:1421";
const code = "a".repeat(64);
const root = new URL("../src-tauri/local-web/", import.meta.url);
const projects = [
  { id:"dev", name:"Design", storage:{tasks:"beads",memories:"markdown"} },
  { id:"test", name:"Onboarding", storage:{environment:"staging",tasks:"linear",memories:"memorycloud"} },
  { id:"live", name:"Store", storage:{environment:"prod",tasks:"postgres",memories:"postgres"} },
];
const tasks = ["Verify keyboard navigation","Review account settings","Choose a launch date","Write release notes"].map((title,i)=>({
  id:"PR-"+(30+i), title, priority:i+1, status:["open","in_progress","blocked","closed"][i],
  description:"<em>Always show this as text</em>", assignee:["Ada","Sam",null,"Taylor"][i],
}));

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({headless:true});
  try {
    const context = await browser.newContext({viewport:{width:1220,height:780}});
    const page = await context.newPage();
    const writes=[];
    page.setDefaultTimeout(11000);
    const wrappingKey=randomBytes(32).toString("base64url");
    const challenges=new Set();
    let paired=null, permit=false;
    const routeApp=async route=>{
      const req=route.request();
      const {pathname,origin:host}=new URL(req.url());
      assert.equal(host, origin);
      if (req.method()==="POST") {
        const headers=req.headers();
        const id=headers["x-yoke-browser"];
        assert.equal(id.length,87);
        if (pathname==="/wrapping-key")return route.fulfill({json:{key:wrappingKey}});
        if (pathname==="/pair" && headers["x-yoke-local"]===code) {
          paired=id;
          return route.fulfill({json:{}});
        }
        if (pathname==="/request")return route.fulfill({json:{code:"AB1234"}});
        if (pathname==="/approval") {
          if(permit) paired=id;
          return route.fulfill({json:{approved:permit}});
        }
        if (id!==paired)return route.fulfill({status:403,body:"Denied"});
        if (pathname==="/challenge") {
          const nonce=randomBytes(32).toString("hex");
          challenges.add(nonce);
          return route.fulfill({json:{nonce}});
        }
        assert.equal(pathname,"/api");
        const nonce=headers["x-yoke-nonce"];
        assert.ok(challenges.delete(nonce));
        const publicKey=await webcrypto.subtle.importKey("raw",Buffer.from(id,"base64url"),{name:"ECDSA",namedCurve:"P-256"},false,["verify"]);
        assert.ok(await webcrypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},publicKey,
          Buffer.from(headers["x-yoke-proof"],"base64url"),Buffer.from(nonce+"\n"+req.postData())));
        const op=req.postDataJSON();
        if (op.op==="forget") {paired=null;return route.fulfill({json:{}});}
        if (["send","sync"].includes(op.op)) writes.push(op);
        const data={
          projects, tasks, memory:[{key:"overview",text:"Saved words"}],
          chat:[{name:"You",body:"Project message"}],
          plow:{state:"ready",chats:[{uid:"team",name:"Team",members:["Ada"]}]},
          messages:[{name:"Ada",body:"Morning!"}],send:{confirmed:true},sync:4
        };
        assert.ok(Object.hasOwn(data,op.op));
        return route.fulfill({json:data[op.op]});
      }
      if(pathname==="/logo.svg")return route.fulfill({contentType:"image/svg+xml",body:readFileSync(new URL("../../src/assets/yoke-lockup-line.svg",root))});
      const file={"/":"index.html","/plow":"index.html","/app.js":"app.js","/style.css":"style.css"}[pathname];
      if(!file) return route.fulfill({status:404,body:""});
      return route.fulfill({body:readFileSync(new URL(file,root)),contentType:{"js":"text/javascript","html":"text/html","css":"text/css"}[file.split(".")[1]]});
    };
    await page.context().route("**/*",routeApp);
    const click=name=>page.getByRole("button",{name,exact:true}).click();
    await page.goto(origin);
    await page.getByRole("button",{name:"Connect this browser"}).waitFor();
    if(process.env.YOKE_PAIR_SHOT)await page.screenshot({path:process.env.YOKE_PAIR_SHOT+"-"+engine.name()+".png"});
    await page.goto(origin+"/plow#"+code);
    await page.getByText("Morning!").waitFor();
    assert.equal(page.url(),origin+"/plow");
    const tab=await page.context().newPage();
    tab.setDefaultTimeout(10000);
    await tab.goto(origin);
    await tab.getByRole("heading",{name:"Design", exact:true}).waitFor();
    assert.equal(await tab.evaluate(()=>localStorage.length+sessionStorage.length),0);
    const privateTab=await browser.newPage();
    await privateTab.route("**/*",routeApp);
    await privateTab.goto(origin);
    await privateTab.getByRole("button",{name:"Connect this browser"}).waitFor();
    await privateTab.close();
    await page.getByLabel("Message",{exact:true}).fill("Test");
    await click("Send");
    await page.getByLabel("Message",{exact:true}).filter({visible:true}).waitFor();
    await page.getByRole("link",{name:"Projects"}).click();
    await click("GitHub sync"); // browser dismisses the confirmation
    await page.getByText("Onboarding").click();
    await click("Linear sync");
    await page.getByText("Synced 4 issues.").waitFor();
    await page.getByText(tasks[0].title).click();
    await page.getByText(tasks[0].description).waitFor();
    await click("Close");
    await page.getByRole("searchbox").fill("Ada");
    assert.equal(await page.locator(".card").count(),1);
    await page.getByRole("searchbox").fill("");
    await click("Memory");
    await page.getByText("Saved words").waitFor();
    await click("Chat log");
    await page.getByText("Project message").waitFor();
    await page.setViewportSize({width:385,height:790});
    await click("Board");
    await page.locator(".card").filter({hasText:tasks[0].title}).waitFor();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    assert.deepEqual(writes,[{op:"send",chat:"team",text:"Test"},{op:"sync",id:"test",tracker:"linear"}]);
    page.once("dialog",dialog=>dialog.accept());
    await click("Forget browser");
    await tab.getByRole("button",{name:"Connect this browser"}).waitFor();
    await click("Connect this browser");
    await page.getByText(/request was declined/).waitFor();
    permit=true;
    await click("Connect this browser");
    await page.getByRole("heading",{name:"Design", exact:true}).waitFor();
    await tab.getByRole("heading",{name:"Design", exact:true}).waitFor();
    await page.close();
    await tab.close();
    const reopened=await tab.context().newPage();
    await reopened.goto(origin+"/plow");
    await reopened.getByText("Morning!").waitFor();
    console.log(engine.name(),"passed local web, new tabs, profile isolation, denial, pairing and revocation");
  } finally { await browser.close(); }
}
