// Headless check of Edit profile in the mock, in Chromium and in WebKit (the app's own engine):
// the name and photo a person sets show in their account row, and people's photos show in the
// project header, on the card of someone waiting to join, in the Share dialog, on the People page
// and in an Owner guest's list. A guest sees the host's name and photo in that list and on the
// host's messages, and the initial of someone with no photo on theirs. A phone's sideways picture
// comes out upright, square and without the rest of its file.
//   python3 scripts/check-ui.py -- node dev/editProfile.check.mjs OUT_DIR
// With --base origin/main it also takes the same views before the change.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
await mkdir(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const before = tag === 'before';

const PLACE = 'taken at home';
/** `jpeg` (red on the left, blue on the right) as a phone held upright saves it: turned on its
 *  side, with a note to turn it back, and with where it was taken. Upright, red is on top. */
function fromAPhone(jpeg) {
  const segment = (marker, body) => Buffer.concat([Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255]), body]);
  const exif = Buffer.concat([
    Buffer.from('Exif\0\0MM\0*\0\0\0\x08\0\x02', 'latin1'),
    Buffer.from([0x01, 0x0e, 0, 2, 0, 0, 0, PLACE.length + 1, 0, 0, 0, 38]), // the description, kept after the two entries
    Buffer.from([0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0]), // the turn
    Buffer.from(`\0\0\0\0${PLACE}\0`, 'latin1'),
  ]);
  return Buffer.concat([jpeg.subarray(0, 2), segment(0xe1, exif), segment(0xfe, Buffer.from(PLACE)), jpeg.subarray(2)]);
}

for (const [engine, launcher] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await launcher.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // The base's mock has no one without a name: say so for it, so both runs show the same person.
    if (before) await page.addInitScript(() => {
      let real;
      Object.defineProperty((window.__TAURI_INTERNALS__ ??= {}), 'invoke', {
        configurable: true,
        get: () => real && (async (cmd, ...rest) => {
          const got = await real(cmd, ...rest);
          return cmd === 'auth_person' && got ? { ...got, name: '', email: 'drodio@example.com' } : got;
        }),
        set: (f) => { real = f; },
      });
    });
    const shot = async (name, at = page) => {
      await page.mouse.move(640, 790);
      await at.screenshot({ path: `${out}/${name}-${tag}-${engine}.png` });
    };
    const open = async (query) => {
      await page.goto(`${process.env.YOKE_MOCK_URL}?update=none&silent=1&relay=up&photos=1&${query}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await page.locator('.side .account-row').waitFor();
    };
    const row = page.locator('.side .account-row');
    const menu = page.locator('.account-menu');
    const dialog = page.getByRole('dialog', { name: 'Edit profile' });
    /** `count` photos under `root`, each read and filling its circle. Looked up afresh each time:
     *  a redraw replaces them. */
    const round = async (root, count) => {
      for (let tries = 0; ; tries++) {
        const faces = await root.locator('.face').evaluateAll((els) => els.map((e) => {
          const { width, height } = e.getBoundingClientRect();
          return { loaded: e.complete && e.naturalWidth > 0, width, height, inside: e.parentElement.clientWidth, tall: e.parentElement.clientHeight };
        }));
        if (faces.length === count && faces.every((f) => f.loaded)) {
          for (const f of faces) assert.ok(Math.abs(f.width - f.inside) < 0.5 && Math.abs(f.height - f.tall) < 0.5 && f.inside === f.tall, `${engine}: a photo doesn't fill its circle: ${JSON.stringify(f)}`);
          return;
        }
        assert.ok(tries < 100, `${engine}: expected ${count} photos, found ${JSON.stringify(faces)}`);
        await page.waitForTimeout(100);
      }
    };

    await open('signedin=1&noname=1&members=5');
    assert.equal(await row.textContent(), 'Ddrodio');
    const header = page.locator('.app-bar .member-avatars');
    await header.waitFor();
    const waiting = page.locator('.agent-prompt').filter({ hasText: 'Wren Ito is waiting to join' });
    await waiting.waitFor();
    if (!before) {
      await round(header, 3);
      await round(waiting, 1);
    }
    assert.deepEqual(await header.locator('.member-avatar').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label'))), ['Sam Ortiz', 'Priya Nair', 'Bo Chen', 'Ada Lovelace', 'Kenji Sato']);
    await shot('1-window');
    await row.click();
    await menu.waitFor();
    await shot('2-menu', page.locator('nav.side'));

    if (!before) {
      await menu.getByRole('menuitem', { name: 'Edit profile' }).click();
      await dialog.waitFor();
      await menu.waitFor({ state: 'detached' });
      const name = dialog.getByRole('textbox', { name: 'Name' });
      assert.equal(await name.inputValue(), 'drodio');
      assert.equal(await name.evaluate((el) => el === document.activeElement), true, 'the name is ready to type over');
      assert.equal(await dialog.getByRole('button', { name: 'Remove photo' }).count(), 0);
      await shot('3-dialog');

      const file = dialog.locator('input[type=file]');
      await file.setInputFiles({ name: 'notes.png', mimeType: 'image/png', buffer: Buffer.from('not a picture') });
      await dialog.getByRole('alert').filter({ hasText: "That picture couldn't be opened. Try another." }).waitFor();
      const plain = await page.evaluate(() => {
        const c = document.createElement('canvas');
        c.width = 600; c.height = 400;
        const g = c.getContext('2d');
        g.fillStyle = '#f00'; g.fillRect(0, 0, 300, 400);
        g.fillStyle = '#00f'; g.fillRect(300, 0, 300, 400);
        return c.toDataURL('image/jpeg', 0.95).split(',')[1];
      });
      const photo = fromAPhone(Buffer.from(plain, 'base64'));
      assert.equal(photo.toString('latin1').split(PLACE).length, 3);
      await file.setInputFiles({ name: 'IMG_0001.jpg', mimeType: 'image/jpeg', buffer: photo });
      const face = dialog.locator('.avatar > .face');
      await face.waitFor();
      assert.equal(await dialog.getByRole('alert').count(), 0, 'a picture that opens clears the last one’s error');
      const made = await face.evaluate(async (img) => {
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.naturalWidth; c.height = img.naturalHeight;
        const g = c.getContext('2d');
        g.drawImage(img, 0, 0);
        const at = (x, y) => { const [r, , b] = g.getImageData(x, y, 1, 1).data; return r > 200 && b < 60 ? 'red' : b > 200 && r < 60 ? 'blue' : `${r},${b}`; };
        return { size: [c.width, c.height], corners: [at(20, 20), at(490, 20), at(20, 490), at(490, 490)], file: atob(img.src.split(',')[1]), type: img.src.slice(0, 23) };
      });
      assert.deepEqual(made.size, [512, 512]);
      assert.deepEqual(made.corners, ['red', 'red', 'blue', 'blue'], `${engine}: the picture came out sideways`);
      assert.equal(made.type, 'data:image/jpeg;base64,');
      assert.ok(!made.file.includes(PLACE), 'what the phone wrote beside the picture stays here');
      assert.ok(made.file.length < 1024 * 1024);

      await name.fill('DROdio');
      const portrait = await page.evaluate(() => {
        const c = document.createElement('canvas');
        c.width = 900; c.height = 600;
        const g = c.getContext('2d');
        g.fillStyle = '#f0d58c'; g.fillRect(0, 0, 900, 600);
        const dot = (x, y, r, fill) => { g.fillStyle = fill; g.beginPath(); g.arc(x, y, r, 0, 2 * Math.PI); g.fill(); };
        dot(450, 640, 230, '#15140f'); dot(450, 250, 155, '#3b2a20'); dot(450, 285, 130, '#f0c9a6');
        dot(402, 280, 12, '#2a221c'); dot(498, 280, 12, '#2a221c');
        g.strokeStyle = '#2a221c'; g.lineWidth = 12; g.beginPath(); g.arc(450, 310, 50, 0.2 * Math.PI, 0.8 * Math.PI); g.stroke();
        return c.toDataURL('image/png').split(',')[1];
      });
      const last = await face.getAttribute('src');
      await file.setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: Buffer.from(portrait, 'base64') });
      await page.waitForFunction((src) => { const f = document.querySelector('.edit-profile .avatar > .face'); return f && f.src !== src; }, last);
      assert.equal(await name.inputValue(), 'DROdio', 'choosing a picture keeps what is typed');
      await shot('4-dialog-filled');
      // Nothing is saved until Save.
      assert.equal(await row.textContent(), 'Ddrodio');
      await name.press('Enter');
      await dialog.getByRole('button', { name: 'Saving…' }).waitFor();
      await dialog.waitFor({ state: 'detached' });
      assert.equal(await row.textContent(), 'DROdio');
      await row.locator('.face').waitFor();
      assert.equal(await row.evaluate((el) => el === document.activeElement), true, 'focus goes back to the row');
      await shot('5-window-saved');
      await row.click();
      await menu.waitFor();
      await shot('6-menu-saved', page.locator('nav.side'));

      await menu.getByRole('menuitem', { name: 'Edit profile' }).click();
      await dialog.getByRole('button', { name: 'Remove photo' }).click();
      await page.keyboard.press('Escape');
      await page.locator('dialog.confirm-dialog', { hasText: 'Discard your changes?' }).getByRole('button', { name: 'Discard', exact: true }).click();
      await dialog.waitFor({ state: 'detached' });
      assert.equal(await row.locator('.face').count(), 1, 'Escape saves nothing');
      await row.click();
      await menu.getByRole('menuitem', { name: 'Edit profile' }).click();
      await dialog.getByRole('button', { name: 'Remove photo' }).click();
      await dialog.getByRole('button', { name: 'Save' }).click();
      await dialog.waitFor({ state: 'detached' });
      assert.equal(await row.textContent(), 'DDROdio');
    } else {
      await page.keyboard.press('Escape');
    }

    await page.locator('.side button.people-invite').click();
    const share = page.locator('.dialog .room.share');
    await share.locator('.share-person').first().waitFor();
    if (!before) await round(share, 4);
    await share.locator('.share-person').first().scrollIntoViewIfNeeded();
    await shot('7-share', page.getByRole('dialog', { name: /^Share the/ }));

    await open('signedin=1&ownphoto=1&members=5');
    await page.locator('.side').getByRole('button', { name: 'People', exact: true }).click();
    const directory = page.locator('main.directory');
    await directory.locator('.dir-person').nth(2).waitFor();
    if (!before) {
      await round(directory, 4);
      await directory.locator('.dir-person').first().locator('.face').waitFor();
    }
    await shot('8-people');

    await page.evaluate(() => {
      const at = Date.now() - 3600_000;
      const said = (id, minute, text, author, answer) => [
        { type: 'sent', id, at: at + minute * 60_000, text, to: '01SEEDLOCAL', label: 'Concierge', author },
        { type: 'reply', id, at: at + (minute + 2) * 60_000, file: `${id}.md`, seq: null, is_final: true, text: answer },
      ];
      localStorage.setItem('yoke-mock-thread-01SEEDLOCAL', JSON.stringify([
        ...said('01MSGHOST', 0, 'Can we ship the new invite email today?', { name: 'Dan Rodio', role: 'host' }, 'Yes. It passed review, and goes out with the next release.'),
        ...said('01MSGANA', 8, 'Please add the German version too.', { id: 'user_ana', name: 'Ana', role: 'guest' }, 'Added. It is in the same release.'),
        ...said('01MSGKIM', 16, 'Is the French one next?', { id: 'user_kim', name: 'Kim Lee', role: 'guest' }, 'Yes, next week.'),
      ]));
    });
    await open('signedin=1&mode=guest&access=owner');
    await page.getByRole('button', { name: "See who's here" }).click();
    await page.getByRole('button', { name: 'Admit Kim Lee' }).waitFor();
    const facts = page.locator('.facts');
    if (!before) {
      await round(facts, 2);
      assert.match(await facts.locator('.room > div:has(.member-avatar)').first().textContent(), /DROdio · Owner · runs this project$/);
      const hosts = page.locator('.thread [data-msg="01MSGHOST"] .who');
      assert.match(await hosts.textContent(), /^DROdioowner, /);
      await round(hosts, 1);
      // Ana has no photo, so her message carries her initial.
      const ana = page.locator('.thread [data-msg="01MSGANA"] .who .member-avatar');
      assert.deepEqual(await ana.allTextContents(), ['A']);
      assert.equal(await ana.locator('.face').count(), 0);
    }
    await shot('9-owner-guest', facts);
    await shot('10-guest-chat', page.locator('main.chat'));

    // Another invited person's photo is on their messages for an Owner, who is given the project's
    // people, without opening that list; a Collaborator isn't, so sees their initials.
    const kims = page.locator('.thread [data-msg="01MSGKIM"] .who .member-avatar');
    await open('signedin=1&mode=guest&access=owner');
    await kims.waitFor();
    if (!before) await kims.locator('.face').waitFor();
    await shot('11-owner-guest-chat', page.locator('main.chat'));
    await open('signedin=1&mode=guest&access=collaborator');
    await kims.waitFor();
    await page.waitForTimeout(1500); // Longer than the mock takes to give an Owner the list and photo.
    assert.equal(await kims.textContent(), 'KL');
    assert.equal(await kims.locator('.face').count(), 0);
    await shot('12-collaborator-guest-chat', page.locator('main.chat'));

    assert.deepEqual(errors, []);
    console.log(`${engine} (${tag}): OK`);
  } finally {
    await browser.close();
  }
}
