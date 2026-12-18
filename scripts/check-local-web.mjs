// Exercise only the embedded host assets. This test intercepts every request,
// including Plow delivery and GitHub sync, before it reaches the network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium, webkit } from "playwright-core";

const origin = "http://127.0.0.1:1421";
const code = "a".repeat(64);
const session = "b".repeat(64);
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
    const page = await browser.newPage({viewport:{width:1220,height:780}});
    const writes=[];
    let paired=false;
    await page.route("**/*", async route => {
      const req=route.request();
      const {pathname,origin:host}=new URL(req.url());
      assert.equal(host, origin);
      if (pathname === "/api") {
        const credential = req.headers()["x-yoke-local"];
        if (!paired && credential === code) {
          paired=true;
          return route.fulfill({json:{session}});
        }
        assert.equal(credential, session);
        const op=req.postDataJSON();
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
      const file={"/":"index.html","/plow":"index.html","/app.js":"app.js","/style.css":"style.css"}[pathname];
      if(!file) return route.fulfill({status:404,body:""});
      return route.fulfill({body:readFileSync(new URL(file,root)),contentType:{"js":"text/javascript","html":"text/html","css":"text/css"}[file.split(".")[1]]});
    });
    const click=name=>page.getByRole("button",{name,exact:true}).click();
    await page.goto(origin);
    await page.getByText("Open this page from Yoke").waitFor();
    await page.goto(origin+"/plow#"+code);
    await page.getByText("Morning!").waitFor();
    assert.equal(page.url(),origin+"/plow");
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
    console.log(engine.name(),"passed local web checks");
  } finally { await browser.close(); }
}
