// Headless check of who said what, by colour: each person has a ring in their own colour around
// their face wherever it is drawn, never green, and the chat's rail has a tick per message in the
// colour of who wrote it, green for every agent. As the host and as an invited person. Then a colour
// chosen in Edit profile, and one a member chose, show in all those places, on messages already there
// and new ones; green is refused, and a colour that isn't one changes nothing. All fixture data.
// SHOT_TAG=before skips the asserts and only takes the pictures.
//   python3 scripts/check-ui.py --timeout 600 --base origin/main -- node dev/speakerColours.check.mjs [OUT_DIR]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const ID = '01SEEDLOCAL';
const GREEN = { light: 'rgb(42, 143, 82)', dark: 'rgb(76, 182, 121)' };
const out = process.argv[2] ?? null;
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';

function events(now) {
  const priya = { id: 'm1', name: 'Priya Nair', role: 'guest' };
  const sam = { id: 'm0', name: 'Sam Ortiz', role: 'guest' };
  const list = [];
  const ask = (id, m, text, author, answer) => {
    list.push({ type: 'sent', id, at: now - m * 60_000, to: ID, label: 'AD', text, ...(author ? { author } : {}) });
    list.push({ type: 'reply', id, at: now - (m - 1) * 60_000, file: `${id}.md`, seq: null, is_final: true, text: answer });
  };
  ask('a', 70, 'Can we give people a little longer to pause during dictation?', priya, 'Yes. The countdown is two seconds longer now, and it starts again whenever they speak.');
  ask('b', 60, 'Does Stop still end the recording at once?', sam, 'Yes. The button and the shortcut both stop it.');
  ask('c', 50, 'Please write that up for the release notes, with a picture of the countdown and one line on how to turn it off.', null, 'Written. It says what changed, why, and where the switch is.');
  ask('d', 40, 'Is the headset covered?', priya, 'Yes, two of them.');
  ask('e', 30, 'What about a noisy room?', sam, 'It keeps up in a café. In a loud one it asks people to say it again.');
  ask('f', 20, '@Priya can you try it on your laptop today?', null, 'I will remind Priya at three.');
  // One an agent posts unasked stays in the channel; the answers above are in their messages' threads.
  list.push({ type: 'posted', id: 'g', at: now - 10 * 60_000, file: 'g.md', text: 'The release notes are up, with the picture of the countdown.' });
  return list;
}

async function run(engine, view, theme = 'light') {
  const green = GREEN[theme];
  const name = `${engine.name()}-${view}${theme === 'dark' ? '-dark' : ''}`;
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    page.setDefaultTimeout(30_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript((t) => localStorage.setItem('yoke.theme', t), theme);
    await page.addInitScript(([key, list]) => localStorage.setItem(key, JSON.stringify(list)), [`yoke-mock-thread-${ID}`, events(Date.now())]);
    // The colours members chose, as the relay would add them to what the host's Mac knows of the room.
    await page.addInitScript(() => {
      let real;
      Object.defineProperty((window.__TAURI_INTERNALS__ ??= {}), 'invoke', {
        configurable: true,
        get: () => real && (async (cmd, ...rest) => {
          const got = await real(cmd, ...rest);
          return cmd === 'guest_view' && got && window.chosenRings ? { ...got, rings: window.chosenRings } : cmd === 'room_view' && got && window.chosenRings ? { ...got, members: got.members.map((m) => ({ ...m, ring: window.chosenRings[m.id] })) } : got;
        }),
        set: (f) => { real = f; },
      });
    });
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none&relay=up&members=3&photos${view === 'guest' ? '&mode=guest&guestnames' : ''}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.thread [data-msg="f"]').waitFor({ state: 'attached' });
    await page.waitForTimeout(800);
    // This check's conversation alone.
    await page.evaluate(async (id) => {
      const { chat } = await import('/src/chat.ts');
      const { render } = await import('/src/app.ts');
      chat.threads.set(id, chat.threads.get(id).filter((e) => /^[a-g]$/.test(e.id)));
      render();
    }, ID);
    await page.waitForTimeout(500);
    const rail = page.locator('.rail');
    const box = await rail.boundingBox();
    await page.mouse.move(box.x + box.width - 8, box.y + box.height * 0.3);
    await page.waitForTimeout(400);
    if (out) await page.screenshot({ path: `${out}/speakers-${name}${tag}.png` });
    if (process.env.SHOT_TAG === 'before') {
      if (view === 'host') await editProfile(page, name);
      return console.log(`${name}: shots only`);
    }

    const seen = await page.evaluate(() => {
      const ring = (e) => (e?.classList.contains('ringed') ? getComputedStyle(e).borderTopColor : null);
      const face = (id) => document.querySelector(`.thread [data-msg="${id}"] > .who .member-avatar`);
      return {
        priya: [ring(face('a')), ring(face('d'))], sam: [ring(face('b')), ring(face('e'))],
        bar: [...document.querySelectorAll('.app-bar .member-avatars > .ringed')].map((e) => [e.getAttribute('title') ?? '', ring(e)]),
        mention: ring(document.querySelector('.thread [data-msg="f"] .person-mention .member-avatar')),
        own: ring(document.querySelector('.account .avatar')),
        mine: ring(face('c')),
        ticks: [...document.querySelectorAll('.rail-line:not(.rail-answers) i:not(.cur):not(.reading)')].map((e) => ({ top: parseFloat(e.style.top), colour: getComputedStyle(e).backgroundColor })),
        reading: (() => { const e = document.querySelector('.rail-line i.reading'); return { top: parseFloat(e.style.top), colour: getComputedStyle(e).backgroundColor }; })(),
        sizes: [...document.querySelectorAll('.thread .who .ringed')].map((e) => [e.offsetWidth, e.offsetHeight]),
      };
    });
    console.log(name, JSON.stringify(seen));
    const [priya, sam] = [seen.priya[0], seen.sam[0]];
    assert.ok(priya && sam && priya !== sam, 'each person has a ring of their own');
    assert.deepEqual([seen.priya[1], seen.sam[1]], [priya, sam], 'the same on every message');
    assert.ok(![priya, sam, seen.own].includes(green), 'no person is green');
    assert.ok(seen.sizes.every(([w, h]) => w === 36 && h === 36), 'a ring keeps the face its size');
    assert.equal(seen.mention, priya, 'and on a mention');
    // The larger picture on the card their name opens.
    await page.locator('.thread [data-msg="d"] > .who .person-pill').hover();
    const card = page.locator('.person-card .member-avatar');
    await card.waitFor();
    assert.deepEqual(await card.evaluate((e) => [getComputedStyle(e).borderTopColor, e.offsetWidth]), [priya, 96], 'and on their card');
    if (out) await page.screenshot({ path: `${out}/card-${name}${tag}.png` });
    if (view === 'host') {
      assert.equal(seen.bar.find(([t]) => t.includes('Priya'))?.[1], priya, 'the same in the top bar');
      assert.ok(seen.own, 'the person at this window has one');
      assert.equal(seen.mine, seen.own, 'on their own messages too');
      // Pointed at, a face in the bar is marked inside its ring, which stays.
      const face = page.locator('.app-bar .member-avatar-open[title*="Priya"]');
      await face.hover();
      assert.deepEqual(await face.evaluate((e) => { const c = getComputedStyle(e); return [c.borderTopColor, c.outlineStyle]; }), [priya, 'solid'], 'pointed at in the top bar');
      if (out) await page.screenshot({ path: `${out}/hover-${name}${tag}.png`, clip: { x: 520, y: 0, width: 160, height: 50 } });
    }
    // A tick for each message the channel shows. The one being read keeps its writer's colour too.
    const mine = view === 'host' ? seen.own : null;
    const want = [priya, sam, mine, priya, sam, mine, green];
    assert.equal(seen.ticks.length, want.length, 'a tick per message');
    seen.ticks.forEach((t, i) => { if (want[i]) assert.equal(t.colour, want[i], `tick ${i}`); });
    const read = seen.ticks.reduce((a, t) => (Math.abs(t.top - seen.reading.top) < Math.abs(a.top - seen.reading.top) ? t : a));
    assert.equal(seen.reading.colour, read.colour, 'the reading tick');
    assert.deepEqual(errors, []);
    if (view === 'host') await choosing(page, name, { priya, sam }, theme);
    else {
      // An invited person sees what another member chose, as the host's Mac sends it.
      await chosen(page, { m1: '#a61b1b', m0: '#2a8f52' }, 'guest-changed', null);
      await page.waitForFunction(() => { const e = document.querySelector('.thread [data-msg="a"] > .who .member-avatar'); return getComputedStyle(e).borderTopColor === 'rgb(166, 27, 27)'; });
      assert.deepEqual(await rings(page, '.thread [data-msg="b"] > .who .member-avatar'), [sam], 'a green one counts as none');
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

/** The ring's colour on each face `where` finds. */
const rings = (page, where) => page.locator(where).evaluateAll((els) => els.map((e) => getComputedStyle(e).borderTopColor));

/** Members choose `colours`, and the app hears of it as `event`. The window keeps the promise: one that
 *  only the check waits for can be thrown away unfinished, which Playwright reports as a navigation. */
const chosen = (page, colours, event, about) => page.evaluate(([colours, event, about]) => {
  window.chosenRings = colours;
  return (window.telling = import('/node_modules/@tauri-apps/api/event.js').then(({ emit }) => emit(event, about)));
}, [colours, event, about]);

async function editProfile(page, name) {
  const dialog = page.getByRole('dialog', { name: 'Edit profile' });
  await page.locator('.side .account-row').click();
  await page.getByRole('menuitem', { name: 'Edit profile' }).click();
  await dialog.waitFor();
  if (out) await page.screenshot({ path: `${out}/choose-${name}${tag}.png` });
  return dialog;
}

async function choosing(page, name, was, theme) {
  const other = (value) => dialog.getByLabel('Another color').evaluate((e, v) => { e.value = v; e.dispatchEvent(new Event('change', { bubbles: true })); }, value);
  const dialog = await editProfile(page, name);
  await other('#2a8f52');
  await dialog.getByRole('alert').filter({ hasText: 'Green is for agents' }).waitFor();
  if (out) await page.screenshot({ path: `${out}/choose-green-${name}${tag}.png` });
  await dialog.getByRole('radio', { name: 'Blue' }).click();
  assert.equal(await dialog.getByRole('alert').count(), 0, 'a good choice clears the refusal');
  // One of the offered colours has a value for each theme.
  const BLUE = theme === 'dark' ? 'rgb(56, 189, 248)' : 'rgb(2, 132, 199)';
  assert.deepEqual(await rings(page, '.edit-profile .avatar'), [BLUE], 'the dialog shows it before Save');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await dialog.waitFor({ state: 'detached' });

  // Two members choose too, one of them something that is no colour. The host's Mac says the room
  // changed, and the window reads it again.
  const RED = 'rgb(166, 27, 27)';
  await chosen(page, { m1: '#a61b1b', m0: 'red;background:url(https://example.com/x)' }, 'room-changed', ID);
  await page.waitForFunction((c) => { const e = document.querySelector('.thread [data-msg="a"] > .who .member-avatar'); return e && getComputedStyle(e).borderTopColor === c; }, RED);
  // Then Priya writes again. Reading the room also read the whole thread: back to this check's own.
  await page.evaluate(async (id) => {
    const { chat } = await import('/src/chat.ts');
    const { render } = await import('/src/app.ts');
    chat.threads.set(id, [...chat.threads.get(id).filter((e) => /^[a-g]$/.test(e.id)), { type: 'sent', id: 'h', at: Date.now(), to: id, label: 'AD', text: 'I tried it. It works.', author: { id: 'm1', name: 'Priya Nair', role: 'guest' } }]);
    render();
  }, ID);
  await page.locator('.thread [data-msg="h"]').waitFor({ state: 'attached' });
  const face = (id) => `.thread [data-msg="${id}"] > .who .member-avatar`;
  assert.deepEqual([...await rings(page, face('a')), ...await rings(page, face('d')), ...await rings(page, face('h'))], [RED, RED, RED], "a member's choice shows on messages old and new");
  assert.deepEqual(await rings(page, '.app-bar .member-avatar[title*="Priya"]'), [RED], 'and in the top bar');
  assert.deepEqual(await rings(page, '.thread [data-msg="f"] .person-mention .member-avatar'), [RED], 'and on a mention');
  assert.deepEqual(await rings(page, face('b')), [was.sam], 'what is no colour changes nothing');
  assert.equal(await page.locator('[style*="example.com"]').count(), 0, 'and reaches no style');
  assert.deepEqual(await rings(page, '.side .account .avatar'), [BLUE], "the viewer's own shows in their account row");
  const ticks = await page.locator('.rail-line:not(.rail-answers) i:not(.cur)').evaluateAll((els) => els.map((e) => getComputedStyle(e).backgroundColor));
  for (const c of [RED, BLUE, was.sam, GREEN[theme]]) assert.ok(ticks.includes(c), `the rail has ${c}: ${ticks}`);
  assert.ok(!ticks.includes(was.priya), 'and none in the colour Priya had');
  const box = await page.locator('.rail').boundingBox();
  await page.mouse.move(box.x + box.width - 8, box.y + box.height * 0.3);
  await page.waitForTimeout(400);
  if (out) await page.screenshot({ path: `${out}/chosen-${name}${tag}.png` });
}

for (const engine of [chromium, webkit]) for (const view of ['host', 'guest']) await run(engine, view);
await run(chromium, 'host', 'dark');
console.log('ok');
