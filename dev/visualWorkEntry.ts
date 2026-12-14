// An opt-in fixture for the production media renderer, not a separate prototype UI.
if (new URLSearchParams(location.search).has("visual-work")) {
  localStorage.setItem("yoke.view", "chat");
  await import("./mock");
  const {state} = await import("../src/app");
  const project = state.projects[0] ?? {id:"01SEEDLOCAL"};
  if (project) {
    const key = `yoke-mock-thread-${project.id}`;
    if (!localStorage.getItem("yoke.visual-work.seeded")) {
      const picture = (label: string, color: string) => {
        const canvas = document.createElement("canvas");canvas.width=560;canvas.height=260;
        const ctx=canvas.getContext("2d")!;ctx.fillStyle=color;ctx.fillRect(0,0,560,260);ctx.fillStyle="#faf9f5";ctx.fillRect(24,24,512,212);ctx.fillStyle="#15140f";ctx.font="22px sans-serif";ctx.fillText(label,46,70);ctx.fillStyle="#d4d1c8";ctx.fillRect(46,100,240,10);ctx.fillRect(46,125,330,10);ctx.fillStyle="#ffb200";ctx.fillRect(46,170,110,32);return canvas.toDataURL();
      };
      const options=["A · Quiet","B · Editorial","C · Compact"];
      const images=options.map((label,i)=>`![${label}](${picture(label,["#e7e4dc","#deded4","#d5dce0"][i])})`).join("\n\n");
      const reference={id:"landing-page",url:location.origin+"/dev/visualWorkPage.html",title:"Make room for the work",snapshot:picture("Make room for the work.","#e7e4dc"),revision:"r1",capturedAt:new Date().toISOString()};
      localStorage.setItem(key,JSON.stringify([{type:"posted",id:"01M9MAJBPEPKKS6V7RJBGMYF46",at:Date.now(),file:"visual-work.md",text:"re: yoke-7k2.6\n\nThree directions. I recommend A.\n\n"+images+"\n\n```preview\n"+JSON.stringify(reference)+"\n```"}]));
      localStorage.setItem("yoke.visual-work.seeded","1");
      location.reload();
    }
  }
} else { await import("./mock"); }
export {};
