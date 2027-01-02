// How to show each release feature in dev/mock.html, by the demo id its bullet names. A scene
// gets the mock already loaded (with `query` added to its URL), brings the feature on screen,
// and returns the selector to frame. Add one for each new feature bullet before a release.
// A chat thread redraws on its first polls and replaces its rows, so a step on a chat row can fail
// with "not attached to the DOM" in CI's capture after passing locally: start the steps again on a
// detach, as `reactions` does.
// `steps` are the notes that walk through the enlarged picture, in order: each is what to say and
// the control it's about (`at`: a Playwright selector; the first match inside the picture counts).

import { openProjectMenu } from '../../dev/projectMenu.mjs';
import { openReplies, record } from '../../dev/threadFixture.mjs';

/** Scroll `it` into view. Unlike hover or click, Playwright's scroll gives up when a redraw replaces
 *  the element meanwhile, as the chat's does a moment after a message arrives. */
async function bring(it) {
  for (let left = 5; ; left--) {
    try {
      return await it.scrollIntoViewIfNeeded();
    } catch (e) {
      if (!left || !/not attached/.test(e.message)) throw e;
    }
  }
}

/** Show Share's invite history once its link is copied. Fails when the copy was refused, which the picture would show. */
async function openHistory(page) {
  const copied = page.locator('.share-next'), note = page.locator('.share-note');
  await copied.or(note).first().waitFor();
  if (!(await copied.count())) throw Error(`The link wasn't copied: ${await note.innerText()}`);
  const fold = page.locator('.share-history');
  if (!(await fold.evaluate((d) => d.open))) await fold.locator('summary').click();
}

const view = (page, name) => page.evaluate(async (v) => (await import('/src/app.ts')).setView(v), name);

/**
 * Marks the element a locator finds as the one to frame, and returns the selector for it. Only for
 * something that stays put: a panel or dialog that redraws once its data loads replaces the marked
 * element, so return a stable class selector for those, after waiting for what loads.
 */
const frame = async (locator) => {
  // The window remembers it marked something, so a mark a redraw drops can be told from none.
  await locator.evaluate((el) => { el.setAttribute('data-release-frame', ''); window.__releaseFramed = true; });
  return '[data-release-frame]';
};

/**
 * Waits until the first element `selector` (a CSS selector) finds has stayed the same node for
 * `quietMs`, then scrolls it into view, in the page in one step. A panel that redraws as it
 * loads (the Board's drawer is replaced a few times just after it opens) detaches the node a
 * locator found, so a locator's scroll or box read in between fails with "not attached to the
 * DOM" or finds nothing to capture.
 */
const settled = (page, selector, quietMs = 500) => page.waitForFunction(({ selector, quietMs }) => {
  const seen = (window.__settled ??= {});
  const el = document.querySelector(selector);
  const now = performance.now();
  if (!el || seen[selector]?.el !== el) {
    seen[selector] = { el, since: now };
    return false;
  }
  if (now - seen[selector].since < quietMs) return false;
  el.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  return true;
}, { selector, quietMs }, { polling: 50 });

const SAM = { id: 'm1', name: 'Sam Ortiz', role: 'guest' }, PRIYA = { id: 'm2', name: 'Priya Nair', role: 'guest' };
const said = (id, minutes, text, author) => ({ type: 'sent', id, at: Date.now() - minutes * 60_000, label: 'AD', text, author });

/** Shows the selected project's chat holding only `events`, once the message `last` is drawn; without
 *  `last`, once the chat shows as empty. The page keeps the work it started: Chromium can drop a
 *  promise only `evaluate` waits on, which fails it with "Execution context was destroyed" though
 *  nothing navigated. */
const chatOf = async (page, events, last) => {
  await view(page, 'chat');
  await page.evaluate((events) => {
    window.__chatOf = (async () => {
      const [{ state, render }, { chat, loadThreads }] = await Promise.all([import('/src/app.ts'), import('/src/chat.ts')]);
      localStorage.setItem(`yoke-mock-thread-${state.selected}`, JSON.stringify(events.map((e) => ({ ...e, to: state.selected }))));
      chat.threads.delete(state.selected);
      await loadThreads(state.projects);
      render();
    })();
  }, events);
  await page.locator(last ? `.thread [data-msg="${last}"]` : '.chat-start').waitFor();
};

/** Rewinds every project's read marks, for its chat and its agents' talk, so the mock's lines count as new. */
const unread = (page) => page.evaluate(async () => {
  const [{ render, state }, { chat }, { agentsCursor }, { saveCursors }] = await Promise.all(
    ['/src/app.ts', '/src/chat.ts', '/src/inboxLogic.ts', '/src/inboxRead.ts'].map((m) => import(m)),
  );
  const start = { k: '', n: 0 };
  saveCursors(chat.viewer, Object.fromEntries(state.projects.flatMap((p) => [[p.id, start], [agentsCursor(p.id), start]])));
  render();
});

/** Gives the host a name. The mock calls them "Me". */
const hostNamed = (page, name) => page.evaluate((n) => {
  const ipc = window.__TAURI_INTERNALS__, mock = ipc.invoke.bind(ipc);
  ipc.invoke = async (cmd, ...rest) => (cmd === 'host_name' ? n : mock(cmd, ...rest));
}, name);

/** Settings, from the account menu, scrolled to one section by its heading. */
const settings = async (page, section) => {
  await page.locator('nav.side .account button.account-row, nav.side .account .account-more').first().click();
  const item = page.getByRole('menuitem', { name: 'Settings', exact: true });
  await item.click();
  // Closing the menu redraws the sidebar and Settings; scroll once both have settled.
  await item.waitFor({ state: 'detached' });
  const heading = page.locator('main h2').filter({ hasText: new RegExp(`^${section}$`) }).first();
  await heading.waitFor();
  await heading.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  return heading.locator('xpath=ancestor::section[1]');
};

/** The first card under Accounts in Settings. */
const FIRST_ACCOUNT = 'section.accounts .account:not(.account ~ .account)';

/** Drags over part of the chat, which opens the picture of it with its buttons. */
const selectPart = async (page) => {
  await view(page, 'chat');
  await page.locator('main.chat .thread .msg').first().waitFor();
  await settled(page, 'main.chat .thread .msg');
  // The mock answers a selection with a stock drawing: show what is really there.
  const clip = { x: 428, y: 212, width: 440, height: 166 };
  const picture = `data:image/png;base64,${(await page.screenshot({ clip })).toString('base64')}`;
  await page.evaluate((shot) => {
    const ipc = window.__TAURI_INTERNALS__, mock = ipc.invoke.bind(ipc);
    ipc.invoke = async (cmd, ...rest) => (cmd === 'selection_capture' ? shot : mock(cmd, ...rest));
  }, picture);
  // The note that comes with the first pictures would cover the chat.
  await page.evaluate(() => localStorage.setItem('yoke.drag-capture', '{"known":true}'));
  await page.mouse.move(clip.x, clip.y);
  await page.mouse.down();
  await page.mouse.move(clip.x + clip.width, clip.y + clip.height, { steps: 6 });
  await page.mouse.up();
};

export const SCENES = {
  'shipped-thread': {
    alt: 'A thread where Yoke tells the person who asked for something that it is out, with a link to what’s new',
    query: 'people=1&relay=up&calm&silent=1&update=none',
    steps: [
      { text: 'What someone asked for in the chat.', at: '.thread-panel .thread-list [data-msg="ask-csv"]' },
      { text: 'Once it’s out, Yoke tells them in the same thread, with a link.', at: '.thread-panel .thread-list a:has-text("What\'s new in v2.4")' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      const priya = { id: 'm0', name: 'Priya Nair', role: 'guest' };
      await chatOf(page, [
        said('ask-csv', 180, 'Can we export the plant list as a spreadsheet?', priya),
        { type: 'reply', id: 'ask-csv', at: Date.now() - 176 * 60_000, file: 'ask-csv.md', seq: null, is_final: true, text: 'Yes. I made a task for it and started on it.' },
        { type: 'posted', id: 'ask-csv-out', at: Date.now() - 4 * 60_000, file: 'shipped-askcsv-garden-1.md', answers: 'ask-csv', text: '@Priya-Nair, what you asked for is out in v2.4: “Export the plant list as a spreadsheet”.\n\n[What\'s new in v2.4](https://github.com/example/garden/releases/tag/v2.4)' },
      ], 'ask-csv');
      await openReplies(page, 'export the plant list');
      await page.locator('.thread-panel .thread-list a', { hasText: "What's new in v2.4" }).waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'save-pictures': {
    alt: 'A message with two pictures, each with Copy and Download, and Download all for the message',
    query: 'people=1&relay=up&calm&silent=1&update=none',
    steps: [
      { text: 'Copy this picture, or download it.', at: '[data-msg="signs"] .image-tool[aria-label="Download picture"]' },
      { text: 'Download every picture in the message at once.', at: '[data-msg="signs"] .download-all' },
    ],
    run: async ({ page }) => {
      const pictures = await page.evaluate(() => [['Green sign', '#e1eee4', '#315f46'], ['Yellow sign', '#f6e7b8', '#7a4b12']].map(([name, paper, ink]) => {
        const canvas = document.createElement('canvas');
        canvas.width = 640; canvas.height = 260;
        const c = canvas.getContext('2d');
        c.fillStyle = paper; c.fillRect(0, 0, 640, 260);
        c.fillStyle = ink; c.font = 'bold 44px sans-serif'; c.fillText('Garden open day', 60, 120);
        c.font = '26px sans-serif'; c.fillText('Saturday from ten', 60, 175);
        return `![${name}](${canvas.toDataURL('image/png')})`;
      }));
      const priya = { id: 'm0', name: 'Priya Nair', role: 'guest' };
      await chatOf(page, [said('signs', 12, ['Two signs for the gate. Which one do you like?', ...pictures].join('\n\n'), priya)], 'signs');
      const media = page.locator('main.chat [data-msg="signs"] .message-media:not(:has(.message-image.loading))');
      await media.nth(1).waitFor();
      await settled(page, 'main.chat [data-msg="signs"]');
      await media.first().hover();
      return { selector: 'main.chat [data-msg="signs"]', pad: 8 };
    },
  },
  'drop-files': {
    alt: 'Three files dropped on the message box, attached to a message, with a dashed line around the box',
    query: 'signedin=1&relay=up&silent=1&update=none&calm',
    steps: [
      { text: 'Drop files from Finder anywhere on the message box.', at: '.composer-wrap .vc.drop .vc-text' },
      { text: 'Each one is attached to your message.', at: '.composer-wrap .attach-strip .attach-chip' },
    ],
    run: async ({ page }) => {
      await chatOf(page, []);
      const box = page.locator('.composer-wrap .vc-text').first();
      await box.click();
      await page.keyboard.type('Here is everything for the open day');
      await page.evaluate(() => {
        window.__dropped = ['/Users/ana/Garden/Planting plan.pdf', '/Users/ana/Garden/Price list.csv', '/Users/ana/Garden/Welcome talk.m4a'];
        const files = new DataTransfer();
        for (const path of window.__dropped) files.items.add(new File(['garden'], path.split('/').pop()));
        const on = (type) => document.querySelector('.composer-wrap .vc').dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: files }));
        on('dragover');
        on('drop');
      });
      await page.locator('.composer-wrap').getByText('Welcome talk').first().waitFor();
      // The line shows while a file is held over the box.
      await page.evaluate(() => {
        const files = new DataTransfer();
        files.items.add(new File(['garden'], 'Map.pdf'));
        document.querySelector('.composer-wrap .vc').dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: files }));
      });
      await settled(page, '.composer-wrap .vc.drop');
      return { selector: '.composer-wrap .vc.drop', pad: 20 };
    },
  },
  'remove-mac': {
    alt: 'The question Yoke asks before it removes another of your paired Macs, with what happens to that Mac',
    query: 'signedin=1&nodemacs=paired&silent=1&update=none',
    steps: [
      { text: 'It names the Mac and says what happens to it.', at: '#confirm-dialog-detail' },
      { text: 'Nothing changes until you press this.', at: 'dialog[aria-labelledby="confirm-dialog-title"] button:text-is("Remove Studio")' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await settings(page, 'Macs');
      const paired = page.locator('.your-macs-section');
      await paired.locator('.your-macs li').nth(2).waitFor();
      await paired.evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await paired.locator('.your-macs-remove').first().click();
      return { selector: 'dialog[aria-labelledby="confirm-dialog-title"] > section', pad: 24 };
    },
  },
  'edit-report': {
    alt: 'Report a problem after agents didn’t start, with the facts that will be sent in a box you can edit',
    query: 'signedin=1&silent=1&update=none&calm',
    steps: [
      { text: 'Facts about the failed start. Change or delete any of them.', at: '.report textarea.diagnostics' },
      { text: 'What the box shows is what goes, and only when you press this.', at: '.report button:text-is("Send report")' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 900 });
      await page.evaluate(async () => {
        const [{ openRepairReport }, { state }] = await Promise.all([import('/src/components/reportProblem.ts'), import('/src/app.ts')]);
        openRepairReport(state.selected);
      });
      const report = page.locator('form.report');
      await report.locator('[name=email]').fill('ana@example.com');
      await report.locator('[name=subject]').fill('My agents don’t start');
      await report.locator('[name=message]').fill('I pressed Start agents after lunch and nothing came up.');
      const box = report.locator('textarea.diagnostics');
      await page.waitForFunction(() => document.querySelector('form.report textarea.diagnostics')?.value.includes('## Steps'));
      // Shortened, as a person can: some of the facts taken out.
      const facts = await box.inputValue();
      const part = (head) => facts.split(/^(?=## )/m).find((s) => s.startsWith(`## ${head}`)).trim();
      await box.fill([part('Versions').split('\n').filter((l) => /^## |Yoke|Claude|macOS/.test(l)).join('\n'), part('Steps'), part('Resources').split('\n').slice(0, 3).join('\n')].join('\n\n'));
      return { selector: 'form.report', pad: 20 };
    },
  },
  'format-message': {
    alt: 'A message being written, with its heading, bold words and bullets shown formatted, and a row of format buttons',
    query: 'silent=1&update=none',
    steps: [
      { text: 'Words show formatted while you write, as they will in the chat.', at: '.composer-wrap .vc-text [class="vc-is-heading"]' },
      { text: 'Press a button, or its key, to format the words you selected.', at: '.composer-wrap .vc-format button[aria-label="Bold"]' },
    ],
    run: async ({ page }) => {
      const box = page.locator('.composer-wrap .vc-text').first();
      await box.click();
      for (const [i, line] of ['## Open day plan', '**Saturday:** gates open at *ten*', '- Signs for the car park', 'Tea for 80 people'].entries()) {
        if (i) await page.keyboard.press('Shift+Enter');
        await page.keyboard.type(line);
      }
      await settled(page, '.composer-wrap .vc-box');
      return { selector: '.composer-wrap .vc-box', pad: 60 };
    },
  },
  'task-mention': {
    alt: 'A task’s discussion: one message answered by the agent it names, and one picked up by the agent on the task',
    query: 'people=1&calm&silent=1&update=none',
    steps: [
      { text: 'Name an agent with @ and the message goes to it, whoever has the task.', at: '.drawer .discussion-line.mine .agent-pill' },
      { text: 'Who has your message, and whether they have answered.', at: '.drawer .discussion-line.mine .discussion-status' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await chatOf(page, []);
      await view(page, 'board');
      await page.locator('main.board [data-bead="srch-42"]').click();
      await settled(page, '.drawer .task-compose .vc-text');
      const box = page.locator('.drawer .task-compose .vc-text');
      // The sample agents don't answer in a picture, so what they say is recorded here.
      const reply = async (words, event) => {
        const id = await page.evaluate(async (words) => {
          const [{ chat }, { state }] = await Promise.all([import('/src/chat.ts'), import('/src/app.ts')]);
          return chat.threads.get(state.selected).findLast((e) => e.type === 'sent' && e.text.includes(words)).id;
        }, words);
        await record(page, { type: 'reply', id, at: Date.now(), ...event(id) });
      };
      const says = (words, status) => page.locator('.drawer .discussion-line.mine', { hasText: words }).locator('.discussion-status', { hasText: status }).waitFor();
      await box.click();
      await page.keyboard.type('Could @test');
      await page.locator('.drawer .mention-row[data-kind="agents"]', { hasText: '@tests' }).waitFor();
      await page.keyboard.press('Enter');
      await page.keyboard.type('check this on news pages too?');
      await page.keyboard.press('Enter');
      await says('news pages too', 'Sent to tests');
      await reply('news pages too', (id) => ({ file: `${id}.md`, seq: null, is_final: true, text: 'Yes. Fresh news pages now rank first, and older pages keep their place.' }));
      await says('news pages too', 'Answered by tests');
      await box.click();
      await page.keyboard.type('Then turn it on for everyone');
      await page.keyboard.press('Enter');
      await says('on for everyone', 'Sent to ranker');
      await reply('on for everyone', (id) => ({ file: `${id}.1.md`, seq: 1, is_final: false, text: 'Looking into it.' }));
      await says('on for everyone', 'Picked up by ranker');
      await settled(page, '.drawer .discussion-line:last-child');
      return { selector: '.drawer', pad: 0 };
    },
  },
  'admin-agent-started': {
    alt: 'The Inbox row for an agent an invited Admin added to your Mac, with who asked and Dismiss',
    query: 'members&relay=up&startedhire&calm&silent=1&update=none',
    steps: [
      { text: 'Who asked for the agent, and when it started.', at: '.inbox-request .inbox-hire-added' },
      { text: 'Dismiss takes the row away. The agent keeps running.', at: '.inbox-request:has(.inbox-hire-added) button:text-is("Dismiss")' },
    ],
    run: async ({ page }) => {
      await page.getByRole('button', { name: /^Inbox/ }).first().click();
      await settled(page, '.inbox-request:has(.inbox-hire-added)');
      return { selector: '.inbox-request:has(.inbox-hire-added)', pad: 80 };
    },
  },
  'own-agent-codex': {
    alt: 'Add agents in a shared project, with Codex picked for an agent that runs on your own Mac',
    query: 'access=owner&relay=up&joined=1&project=Launch&silent=1&update=none',
    steps: [
      { text: 'Pick Claude or Codex for your own agent.', at: '[aria-label="Kind of your agent"] button:has-text("Codex")' },
      { text: 'It starts on your Mac, with the login you use there.', at: 'form[aria-label="Your own agent"] button:text-is("Start on this Mac")' },
    ],
    run: async ({ page }) => {
      await openProjectMenu(page);
      await page.getByRole('navigation', { name: 'Projects' }).locator('.proj', { has: page.locator('.name', { hasText: 'Launch' }) }).click();
      await page.locator('.app-bar h1', { hasText: 'Launch' }).waitFor();
      await page.locator('.panel-add-agent').click();
      const mine = page.locator('.dialog form[aria-label="Your own agent"]');
      await mine.getByRole('list', { name: 'Kind of your agent' }).getByRole('button', { name: 'Codex' }).click();
      await mine.locator('[name="own-agent"]').fill('builder-kai');
      await settled(page, '.dialog form[aria-label="Your own agent"]');
      return { selector: '.dialog', pad: 30 };
    },
  },
  'usage-note': {
    alt: 'The note that says what anonymous usage Yoke shares, with Turn off and OK',
    query: 'usage=ask&calm&silent=1&update=none',
    steps: [
      { text: 'What is sent, and what never is.', at: '.usage-note p strong' },
      { text: 'Turn off stops it. Settings has the same switch.', at: '.usage-note button:text-is("Turn off")' },
    ],
    run: async ({ page }) => {
      await settled(page, '.usage-note');
      return { selector: '.usage-note', pad: 40 };
    },
  },
  'first-screen': {
    alt: 'The first screen of a new Yoke: Start a project, a box for an invite link, and links to the handbook and the docs',
    query: 'mode=fresh&update=none&relay=up',
    steps: [
      { text: 'Start a project, or paste an invite link to join one.', at: 'main.first-run button:text-is("Start a project")' },
      { text: 'Something to read, whenever you like.', at: 'main.first-run .first-run-reading h2' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await page.locator('main textarea[name=link]').waitFor();
      await settled(page, 'main.first-run');
      return { selector: 'main.first-run', pad: 0 };
    },
  },
  'share-social': {
    alt: 'A picture ready to share, with a caption and buttons for X, LinkedIn and Facebook',
    steps: [
      { text: 'Write a caption to go with the picture.', at: '.viewer-share-options textarea' },
      { text: 'Pick a site; Yoke copies the picture and opens a new post.', at: '.viewer-share-options button:text-is("X")' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 1100 });
      await page.evaluate(async () => {
        const { openViewer } = await import('/src/components/attachmentViewer.ts');
        const canvas = document.createElement('canvas');
        canvas.width = 480; canvas.height = 240;
        const c = canvas.getContext('2d');
        c.fillStyle = '#e1eee4'; c.fillRect(0, 0, 480, 240);
        c.fillStyle = '#315f46'; c.font = '28px sans-serif'; c.fillText('The garden is open', 70, 100);
        c.font = '18px sans-serif'; c.fillText('Saturday · Come and grow with us', 70, 150);
        openViewer({ name: 'Garden opening.png', picture: canvas.toDataURL('image/png') });
      });
      await page.getByRole('button', { name: 'Share', exact: true }).click();
      await page.locator('.viewer-share-options textarea').fill('Come to our garden open day this Saturday.');
      return { selector: '.viewer-share-options', pad: 40 };
    },
  },
  'chat-search-bar': {
    alt: 'Search chats beside Chat and Sketch in Discuss',
    steps: [
      { text: 'Search the messages and replies this window holds across your chats.', at: '.chat-search' },
      { text: 'Open the folded Agents panel beside search.', at: '.agents-panel-open' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      const launch = page.getByRole('button', { name: 'Search chats', exact: true });
      for (const [width, colorScheme] of [[760, 'dark'], [1280, 'light']]) {
        await page.setViewportSize({ width, height: 675 });
        await page.emulateMedia({ colorScheme });
        await page.waitForFunction(() => {
          const button = document.querySelector('.chat-search');
          if (!button) return false;
          const bar = button.closest('.build-bar'), r = button.getBoundingClientRect();
          return bar.scrollWidth <= bar.clientWidth && button.contains(document.elementFromPoint(r.right - 2, r.top + r.height / 2));
        }, undefined, { timeout: 3000 }).catch(() => { throw new Error(`Chat search overflows or cannot be pressed at ${width}px`); });
      }
      await launch.focus();
      await page.keyboard.press('Enter');
      const input = page.getByRole('combobox', { name: 'Search chats', exact: true });
      await input.fill('fresher ranking');
      await page.locator('.command-results [aria-label="Messages"] .command-option').first().waitFor();
      await page.evaluate(async () => (await import('/src/app.ts')).render());
      if (await input.inputValue() !== 'fresher ranking' || !await input.evaluate((el) => el === document.activeElement)) throw new Error('A redraw lost the chat search or its focus');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.activeElement?.classList.contains('chat-search'));
      await page.getByRole('button', { name: 'Collapse the agents panel', exact: true }).click();
      await page.locator('.build-bar > .agents-panel-open').waitFor();
      const spacing = await launch.evaluate((button) => {
        const bar = button.closest('.build-bar');
        const controls = [button, ...[...bar.children].slice([...bar.children].indexOf(button) + 1).filter((el) => el.matches('.new-chat, .agents-panel-open'))];
        const gaps = () => controls.slice(1).map((el, i) => el.getBoundingClientRect().left - controls[i].getBoundingClientRect().right);
        const normal = gaps();
        return normal;
      });
      if (!spacing.length || spacing.some((gap) => gap < 0 || gap > 14)) throw new Error(`Chat search leaves a gap beside the folded Agents opener: ${spacing}`);
      return { selector: '.build-bar', pad: 24 };
    },
  },
  'search-filters': {
    alt: 'Chat search with filters for the writer, mentions, links, threads and Activity',
    steps: [
      { text: 'Combine these filters to narrow the loaded chat history.', at: '.command-filters' },
      { text: 'Search with words or use a modifier such as is:thread.', at: '.command-search input' },
    ],
    query: 'calm&silent&update=none&relay=up&members=3',
    run: async ({ page }) => {
      const answer = (id, minutes, text) => ({ type: 'reply', id, at: Date.now() - minutes * 60_000, file: `${id}.md`, seq: null, is_final: true, text });
      await chatOf(page, [
        said('find-photo', 50, 'Which photo goes on the launch page?', PRIYA),
        answer('find-photo', 48, 'The one from the workshop. I cropped it for phones too.'),
        said('find-price', 40, 'What is left before the new pricing page goes out?', SAM),
        answer('find-price', 38, 'Two things: the yearly price and the FAQ.'),
        said('find-lunch', 30, 'Lunch order goes in at noon', PRIYA),
      ], 'find-lunch');
      await page.keyboard.press('Meta+k');
      await page.getByRole('combobox', { name: 'Search commands' }).fill('is:thread');
      await page.locator('.command-filters button[aria-pressed="true"]').waitFor();
      return { selector: '.command-palette', pad: 50 };
    },
  },
  'project-without-agents': {
    alt: 'A new project without agents, ready for messages and inviting someone with agents',
    query: 'calm&relay=up&signedin=1&silent=1&update=none',
    steps: [
      { text: 'Write to the people in the project without setting up agents.', at: '.vc-text' },
      { text: 'Invite someone who can bring their own agents.', at: '.no-agents button:text-is("Invite someone with agents")' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await page.keyboard.press('Meta+n');
      await page.locator('main input[name=name]').fill('Garden');
      await page.getByRole('checkbox', { name: 'Make it without agents', exact: true }).check();
      await page.locator('main').getByRole('button', { name: 'Add project', exact: true }).click();
      await page.locator('.no-agents').waitFor();
      // The sample data's other Mac has agents of other projects: folded, so the new project doesn't look staffed.
      await page.getByRole('button', { name: /^Fold the agents on (?!this Mac)/ }).click();
      return { selector: '.window', pad: 0 };
    },
  },
  'support-inbox': {
    alt: 'The Inbox lists support tickets, including an answer ready to open',
    query: 'supporttickets&signedin=1&silent=1&update=none',
    steps: [
      { text: 'New support updates appear here.', at: 'section[aria-label="Support tickets"] h2' },
      { text: 'Press a ticket to read it in your browser.', at: 'section[aria-label="Support tickets"] .ticket-inbox-item' },
    ],
    run: async ({ page }) => {
      await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
      await page.locator('section[aria-label="Support tickets"] .ticket-inbox-item').nth(2).waitFor();
      return { selector: 'section[aria-label="Support tickets"]', pad: 30 };
    },
  },
  'ask-worked': {
    alt: 'An ask that has shipped, with Works and Not yet to answer whether it worked',
    query: 'shipped&signedin=1&silent=1&update=none',
    steps: [
      { text: 'Yoke asks once the work from your message is out.', at: '.shipped-row .shipped-ask' },
      { text: 'Answer Works, or explain what is still wrong with Not yet.', at: '.shipped-row button:text-is("Not yet")' },
    ],
    run: async ({ page }) => {
      await page.evaluate(async () => {
        const { HOOLI_BEADS } = await import('/dev/memoryFixture.ts');
        const { loadBeadIds } = await import('/src/chat.ts');
        HOOLI_BEADS.push({ ...HOOLI_BEADS[0], id: 'garden-shipped', title: 'Stop recording with Escape', status: 'closed', issue_type: 'task', parent: null,
          description: 'Yoke msg-01MADK2QG7A1B2C3D4E5F6G7H8', closed_at: new Date(Date.now() - 20 * 60_000).toISOString(), close_reason: 'Merged in #213 (c38c9287)' });
        await loadBeadIds('01SEEDLOCAL');
      });
      await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
      await page.locator('.shipped-row').waitFor();
      return { selector: '.shipped-row', pad: 50 };
    },
  },
  'urgent-tasks': {
    alt: 'The Inbox offers to lower four quiet Urgent tasks to High, with a Keep choice for each',
    query: 'urgent=12&signedin=1&silent=1&calm&update=none',
    steps: [
      { text: 'Each row says why this task was offered.', at: '.urgent-rows' },
      { text: 'Nothing is lowered until you press this.', at: 'button:text-is("Lower 4 to High")' },
    ],
    run: async ({ page }) => {
      await page.evaluate(async () => {
        const { HOOLI_BEADS } = await import('/dev/memoryFixture.ts');
        const { loadBeadIds } = await import('/src/chat.ts');
        const titles = ['Say why a sign-in failed', 'Retry a dropped upload', 'Keep the draft when the window closes', "Show the host's local time"];
        for (let i = 0; i < 12; i++) {
          HOOLI_BEADS.push({ ...HOOLI_BEADS[0], id: `yoke-u${i + 1}`, title: titles[i] ?? `Check garden note ${i + 1}`, status: i === 2 ? 'in_progress' : 'open', assignee: i === 2 ? 'eng1' : null, issue_type: 'task', priority: 0, labels: [], dependencies: [], parent: null });
        }
        await loadBeadIds('01SEEDLOCAL');
      });
      await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
      await page.getByRole('button', { name: 'Lower 4 to High', exact: true }).waitFor();
      return { selector: 'section[aria-label$="Urgent tasks"]', pad: 30 };
    },
  },
  'sketch-group': {
    alt: 'A sketch with a group selected and the individual recipients checked below it',
    query: 'demochannels&demogroup&calm&silent&signedin=1&update=none&relay=up&members=7',
    steps: [
      { text: 'Pick a group to select its people.', at: '.inline-sketch [role="group"][aria-label="Groups"]' },
      { text: 'Check who will get a DM, and untick anyone you like.', at: '.inline-sketch .sketch-dm-people' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      await page.getByRole('button', { name: 'Draw on a canvas', exact: true }).click();
      const sketch = page.locator('.inline-sketch');
      await sketch.locator('.excalidraw').waitFor();
      await sketch.locator('label:has([data-testid="toolbar-rectangle"])').click();
      const canvas = await sketch.locator('canvas').last().boundingBox();
      await page.mouse.move(canvas.x + canvas.width * 0.35, canvas.y + canvas.height * 0.3);
      await page.mouse.down();
      await page.mouse.move(canvas.x + canvas.width * 0.65, canvas.y + canvas.height * 0.65, { steps: 6 });
      await page.mouse.up();
      await sketch.getByLabel('Sketch note', { exact: true }).fill('A sign for the garden entrance');
      await sketch.getByRole('button', { name: 'or Send as a DM', exact: true }).click();
      await sketch.getByRole('group', { name: 'Groups' }).getByRole('checkbox', { name: 'Engineering, 3 of 4 people' }).check();
      return { selector: '.window', pad: 0 };
    },
  },
  'viewer-channels': {
    alt: 'A Viewer reading a public channel, with Join available beside its name',
    query: 'mode=guest&access=viewer&demochannels&joinchannel',
    steps: [
      { text: 'Choose a public channel to read its messages.', at: '.channels [data-channel="c-engineering"]' },
      { text: 'Viewers can join or leave a public channel.', at: '.channel-leave, .channel-join' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await page.getByRole('navigation', { name: 'Channels' }).locator('[data-channel="c-engineering"]').click();
      await page.locator('.channel-leave, .channel-join').first().waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'build-disk-space': {
    alt: 'Settings Disk space explains automatic cleanup and reports its last runs',
    steps: [
      { text: 'Cleanup runs only at the autonomy levels described here.', at: '.build-cleanup > p.help' },
      { text: 'Check when build output was cleared and what was kept.', at: '.build-cleanup .cleanup-runs' },
    ],
    run: async ({ page }) => {
      await page.evaluate(() => {
        const ipc = window.__TAURI_INTERNALS__, mock = ipc.invoke.bind(ipc);
        ipc.invoke = async (cmd, ...rest) => {
          const answer = await mock(cmd, ...rest);
          if (cmd === 'build_cleanup_state') answer.runs = answer.runs.map((r, i) => ({ ...r, host: i ? 'Garden Mac' : 'local' }));
          return answer;
        };
      });
      await settings(page, 'Disk space');
      await page.locator('.build-cleanup .cleanup-runs li').nth(2).waitFor();
      return { selector: '.build-cleanup', pad: 30 };
    },
  },
  'pin-message': {
    alt: 'A thread with its pin pressed, and its message listed under Pinned in the sidebar',
    query: 'demochannels&calm&silent&update=none&relay=up&members=3',
    steps: [
      { text: 'Pin a thread’s first message. Only you see your pins.', at: '.thread-panel .thread-pin' },
      { text: 'Open it again from Pinned, below Threads.', at: '.pin-list .pin-row' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await chatOf(page, [
        said('pin-photo', 50, 'Which photo goes on the launch page?', PRIYA),
        { type: 'reply', id: 'pin-photo', at: Date.now() - 48 * 60_000, file: 'pin-photo.md', seq: null, is_final: true, text: 'The one from the workshop.\n\n<!-- yoke:thread-name The launch page’s photo -->' },
        said('pin-plan', 30, 'What is left before the new pricing page goes out?', SAM),
        { type: 'reply', id: 'pin-plan', at: Date.now() - 28 * 60_000, file: 'pin-plan.md', seq: null, is_final: true, text: 'Two things: the yearly price and the FAQ.\n\n<!-- yoke:thread-name Pricing page launch -->' },
      ], 'pin-plan');
      for (const id of ['pin-photo', 'pin-plan']) {
        await page.locator(`.thread .thread-bar[data-thread="${id}"]`).click();
        await page.locator(`.thread-panel [data-msg="${id}"]`).waitFor();
        await page.locator('.thread-panel .thread-pin').click();
        await page.locator('.thread-panel .thread-pin[aria-pressed="true"]').waitFor();
      }
      await page.locator('.pin-list .pin-row').nth(1).waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'follow-thread': {
    alt: 'A thread between other people, with Following pressed at the top of its panel',
    query: 'calm&silent&update=none&relay=up&members=3',
    steps: [
      { text: 'Press Follow on a thread you haven’t written in. Press again to stop.', at: '.thread-panel .thread-follow' },
      { text: 'Its new replies then show as unread in Threads.', at: '.threads-row' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await chatOf(page, [
        said('follow-photo', 40, 'Which photo goes on the launch page?', PRIYA),
        { type: 'reply', id: 'follow-photo', at: Date.now() - 38 * 60_000, file: 'follow-photo.md', seq: null, is_final: true, text: 'The one from the workshop. I cropped it for phones too.' },
      ], 'follow-photo');
      await page.locator('.thread .thread-bar[data-thread="follow-photo"]').click();
      await page.locator('.thread-panel .thread-follow').click();
      await page.locator('.thread-panel .thread-follow', { hasText: 'Following' }).waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'calendar-offer': {
    alt: 'An agent’s message offering an agreed time, with Add to my calendar',
    query: 'meet&silent=1&update=none',
    steps: [
      { text: 'The time is shown in your own time zone.', at: '.meeting-card .meeting-when' },
      { text: 'Your calendar app opens the event and asks before adding it.', at: '.meeting-card button' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      await page.locator('.meeting-card').first().waitFor();
      await settled(page, '.msg[data-msg^="01MA2R7PVQZH4EQDN36ZJBBQ9B"]');
      return { selector: '.msg[data-msg^="01MA2R7PVQZH4EQDN36ZJBBQ9B"]', pad: 14 };
    },
  },
  'checked-in': {
    alt: 'People in a shared project, with when each last checked in',
    query: 'people&update=none',
    steps: [
      { text: 'When they last used Yoke with this project open.', at: '.dir-checked-in' },
      { text: 'With nothing in the last hour, it says so. It never says someone is away.', at: '.dir-checked-in:text("No recent")' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await page.locator('nav.side .project-sections').getByRole('button', { name: 'People', exact: true }).first().click();
      await page.locator('main.directory .dir-checked-in', { hasText: 'Checked in' }).first().waitFor();
      await settled(page, 'main.directory .dir-checked-in');
      return { selector: '.window', pad: 0 };
    },
  },
  'library-follow-up': {
    alt: 'A Library item listing the follow-up note written about it the next day',
    query: 'library=demo&update=none',
    steps: [
      { text: 'Write a follow-up to any item from here.', at: '.lib-item button[aria-label="Write a follow-up to Launch checklist"]' },
      { text: 'Each item links to the other.', at: '.lib-thread' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await page.locator('nav.side').getByRole('button', { name: 'Library', exact: true }).click();
      const library = page.locator('main.library');
      const item = (title) => library.locator('.lib-item').filter({ has: page.locator('.lib-name', { hasText: title }) });
      await item('Launch checklist').waitFor();
      await library.getByRole('button', { name: 'Expanded', exact: true }).click();
      await item('Launch checklist').getByRole('button', { name: 'Write a follow-up to Launch checklist' }).click();
      await library.locator('.lib-follow-panel .lib-paste').fill('I woke up no longer worried about the launch.');
      await library.locator('.lib-follow-panel').getByRole('textbox', { name: 'Title' }).fill('The next day');
      await library.getByRole('button', { name: 'Add follow-up' }).click();
      await item('The next day').waitFor();
      await item('Launch checklist').locator('.lib-thread').scrollIntoViewIfNeeded();
      return { selector: '.window', pad: 0 };
    },
  },
  'undo-card-move': {
    alt: 'A task’s card on the Board, with a Status picker under its title',
    steps: [
      { text: 'Change a task’s status here, without dragging its card.', at: '.drawer .task-status select' },
      { text: 'The card goes to that column, and the notice that says so has Undo.', at: 'main.board .lane-backlog .card:not(.epic-card)' },
    ],
    // Taken before the move: the notice names the task by its id, which a release picture can't show.
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'board');
      await page.locator('main.board .lane-backlog .card:not(.epic-card) .t').first().click();
      await page.locator('.drawer .task-status select').waitFor();
      await page.locator('.drawer .task-places').getByRole('button', { name: 'Details' }).click();
      await settled(page, '.drawer .task-status');
      return { selector: '.window', pad: 0 };
    },
  },
  'task-session': {
    alt: 'A task’s card naming the agent on it, with a link to that agent’s session',
    steps: [
      { text: 'The agent doing the task.', at: '.drawer .assignee-label .arci-chip' },
      { text: 'Open its live session from here.', at: '.drawer .task-session button' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      // The sample task's agent isn't one of the sample project's: give it one that is.
      await page.evaluate(async () => {
        const { HOOLI_BEADS } = await import('/dev/memoryFixture.ts');
        HOOLI_BEADS.find((b) => b.id === 'srch-42').assignee = 'ops';
      });
      await view(page, 'board');
      await page.locator('main.board [data-bead="srch-42"]').click();
      await page.locator('.drawer .task-session button').first().waitFor();
      await settled(page, '.drawer .task-session');
      // The agent's row at the top of what scrolls, so it and the link are both in the picture.
      await page.locator('.drawer .assignee-label').first().evaluate((el) => el.scrollIntoView({ block: 'start' }));
      return { selector: '.window', pad: 0 };
    },
  },
  'remove-channel': {
    alt: 'The settings of a channel nobody has written in, with Remove channel',
    query: 'members=3&demochannels&calm&silent&relay=up&update=none',
    steps: [
      { text: 'Open the settings of a channel with no messages.', at: '.channel-settings' },
      { text: 'Remove it. Undo brings it back as it was.', at: '.channel-settings-panel .channel-remove' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 810 });
      for (const name of ['ideas', 'garden']) {
        await page.locator('.channel-add').first().click();
        await page.locator('.channel-input').fill(name);
        await page.locator('.channel-form').getByRole('button', { name: 'Add', exact: true }).click();
        await page.locator('.channel-row', { hasText: name }).waitFor();
      }
      await page.locator('.channel-row', { hasText: 'ideas' }).click();
      await page.locator('.channel-settings').click();
      await page.locator('.channel-settings-panel .channel-remove').waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'worker-keys': {
    alt: 'A Worker’s preview in Ship, with its keys listed by name and a form to add one',
    query: 'calm&signedin=1&site=worker&silent=1&update=none',
    steps: [
      { text: 'Saved keys show by name only.', at: '.worker-keys li code' },
      { text: 'Name a key as your code reads it, paste it once and deploy.', at: '.worker-keys .worker-key-form' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 900 });
      await view(page, 'deploy');
      const keys = page.getByRole('group', { name: 'Keys' });
      await keys.getByText('WEATHER_API_KEY').waitFor();
      await keys.getByRole('button', { name: 'Add a key' }).click();
      await keys.getByLabel('Key name').fill('MAPS_API_KEY');
      await keys.getByLabel('Key value').fill('made-up-for-this-picture');
      await settled(page, '.worker-keys');
      return { selector: '.deploy-preview', pad: 10 };
    },
  },
  'who-can-open': {
    alt: 'A private page in Use, with Invite by email and Secret link',
    steps: [
      { text: 'Private limits the page to the project’s signed-in members.', at: '.side-panel .shipped-members, .shipped-people .shipped-members' },
      { text: 'Let someone else in by email or with a secret link. Remove takes it back.', at: '.shipped-people .shipped-way' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'shipped');
      await page.locator('.shipped-tile img.shipped-thumb').first().waitFor();
      await page.locator('.shipped-tile .shipped-visibility').getByRole('button', { name: 'Private', exact: true }).first().click();
      await page.locator('.shipped-people .shipped-way').first().waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'board-view': {
    alt: 'The Board, with tasks in columns',
    steps: [
      { text: 'Each column holds the tasks in one state.', at: 'main.board .lane-in_progress h3' },
      { text: 'Click a task to read its details.', at: 'main.board .lane .card .t' },
    ],
    run: async ({ page }) => {
      await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
      return { selector: 'main.board' };
    },
  },
  'chat-thread': {
    alt: 'Chat with your team and agents',
    steps: [
      { text: 'People and agents write in one thread.', at: 'main.chat .msg .who b' },
      { text: 'Click a task’s pill to read the task.', at: 'main.chat .msg .task-id-pill' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      // The chat opens at its end, where the newest pill can be above the picture.
      const pill = page.locator('main.chat .msg .task-id-pill').last();
      await pill.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
      return { selector: 'main.chat .thread', pad: 0 };
    },
  },
  listen: {
    alt: 'Listen beside an agent’s reply, to hear it read aloud',
    steps: [
      { text: 'Press Listen to hear this reply in one of your Mac’s voices.', at: '[data-release-frame] .listen-button' },
      { text: 'The word being read is highlighted, so you can follow along.', at: '[data-release-frame] p' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      const reply = page.locator('main.chat .msg:not(.them):not(:has(.message-media)):has(.listen-button)').last();
      await reply.hover();
      return { selector: await frame(reply) };
    },
  },
  'read-aloud': {
    alt: 'Settings → Read aloud, with the switch for reading replies aloud in Speak',
    query: 'voice&signedin=1',
    steps: [
      { text: 'Speak reads new replies aloud by default.', at: 'section[aria-label="Read aloud"] h2' },
      { text: 'Turn that off here. Replies then arrive as text and use no reading credits.', at: 'section[aria-label="Read aloud"] [role="switch"]' },
    ],
    run: async ({ page }) => {
      const section = await settings(page, 'Read aloud');
      await section.getByRole('switch', { name: 'Read replies aloud in Speak' }).waitFor();
      return { selector: 'section[aria-label="Read aloud"]', pad: 24 };
    },
  },
  'image-feedback': {
    alt: 'Thumbs up, thumbs down and Sketch on an image in chat',
    query: 'media',
    steps: [
      { text: 'Give an image a thumbs up or down.', at: "main.chat .message-media .image-tool[aria-label='Thumbs up']" },
      { text: 'Choose Sketch to draw on it and send it back.', at: "main.chat .message-media .image-tool[aria-label='Sketch']" },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      // A class, not frame(): the redraw after the image has loaded replaces the message.
      const selector = 'main.chat .message-media:has(.image-feedback):not(:has(.message-image.loading))';
      const media = page.locator(selector).first();
      await bring(media);
      await media.hover();
      return { selector };
    },
  },
  reply: {
    alt: 'A message and its reply in a thread, open beside the chat',
    steps: [
      { text: 'The message opens here with its replies.', at: '.thread-panel .thread-list .msg' },
      { text: 'Write here to answer in the thread.', at: '.thread-panel .vc-text' },
      { text: 'Close it, or press Escape, to go back to the channel.', at: '.thread-panel .side-panel-head button' },
    ],
    run: async ({ page }) => {
      // The picture's own shape, so the thread's message box is in it.
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      await page.locator('main.chat .thread-bar').last().click();
      await page.locator('.thread-panel .thread-list .msg').nth(1).waitFor();
      await page.locator('.thread-panel .vc-send').waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'needs-you': {
    alt: 'The tasks that need you, listed in the Inbox',
    query: 'needs=3',
    steps: [
      { text: 'This counts the tasks that need you, as the Inbox row in the sidebar does.', at: ".inbox section[aria-label='Tasks that need you'] .inbox-count" },
      { text: 'Each task that needs you is listed here. Click one to open it beside the Inbox.', at: ".inbox section[aria-label='Tasks that need you'] .inbox-item" },
    ],
    run: async ({ page }) => {
      await page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
      const tasks = page.locator(".inbox section[aria-label='Tasks that need you']");
      await tasks.locator('.inbox-item').first().waitFor();
      return { selector: ".inbox section[aria-label='Tasks that need you']", pad: 40 };
    },
  },
  'memory-kinds': {
    alt: 'Memory, with a label and icon for each kind of moment, filtered by kind',
    steps: [
      { text: 'Pick a kind to see only those moments.', at: '.mem-kind-filter' },
      { text: 'Each kind has its own label and icon, like Decisions.', at: '.mem-timeline .mem-kind' },
    ],
    run: async ({ page }) => {
      await view(page, 'memory');
      await page.locator('.mem-kind-filter').selectOption('decision');
      await page.locator('.mem-timeline .mem-kind').first().waitFor();
      return { selector: '.mem-head', pad: 120 };
    },
  },
  'invite-people': {
    alt: 'Share the project, with an email invite and someone waiting to be admitted',
    query: 'relay=up',
    steps: [
      { text: 'Choose a role and enter the person’s email address.', at: '[aria-label^="Share the "] input.room-email' },
      { text: 'Select Email invite to prepare the single-use invitation.', at: '[aria-label^="Share the "] button:text-is("Email invite")' },
      { text: 'When the person joins, admitting them sends the project key.', at: '[aria-label^="Share the "] button:text-is("Admit Sam")' },
    ],
    run: async ({ page }) => {
      await page.locator('.side button.people-invite').click();
      const dialog = '[role="dialog"][aria-label^="Share the "]';
      await page.locator(`${dialog} .share-role input[value="viewer"]`).check();
      return { selector: dialog };
    },
  },
  'edit-profile': {
    alt: 'Edit profile, with a name, photo, and Save button',
    steps: [
      { text: 'Enter the name you want people in projects to see.', at: '.edit-profile .profile-name input' },
      { text: 'Save your name and photo.', at: '.edit-profile button:text-is("Save")' },
    ],
    run: async ({ page }) => {
      await page.locator('nav.side .account button.account-row').click();
      await page.getByRole('menuitem', { name: 'Edit profile', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Edit profile' });
      await dialog.getByRole('textbox', { name: 'Name' }).fill('Ana Lee');
      return { selector: '[role="dialog"][aria-label="Edit profile"]' };
    },
  },
  'connected-session': {
    alt: 'A connected session with its client and setup command',
    steps: [
      { text: 'Choose the client you use for the session.', at: '.session-setup select' },
      { text: 'Copy the setup command and run it in the session’s working folder.', at: '.session-setup button[aria-label="Copy code"]' },
    ],
    run: async ({ page }) => {
      await page.locator('.panel-add-agent').click();
      const dialog = page.getByRole('dialog', { name: 'Add agents' });
      await dialog.locator('.where-here').click();
      await dialog.locator('.type-tile', { hasText: 'Session' }).click();
      const form = dialog.getByRole('form', { name: 'Connect a session' });
      await form.getByRole('textbox', { name: 'Name' }).fill('editor');
      await form.getByRole('button', { name: 'Connect', exact: true }).click();
      await bring(form.locator('.session-setup code'));
      return { selector: '.session-setup', pad: 30 };
    },
  },
  'named-products': {
    alt: 'The Add a product form on Deploy',
    steps: [
      { text: 'Give the product a name.', at: '.deploy-product-form label input' },
      { text: 'Choose the folder containing its built site.', at: '.deploy-product-form button[aria-label="Choose folder"]' },
    ],
    run: async ({ page }) => {
      await view(page, 'deploy');
      await page.locator('.deploy-add-product').click();
      const form = page.getByRole('form', { name: 'Add a product' });
      await form.getByRole('textbox', { name: 'Name' }).fill('Customer portal');
      return { selector: '.deploy-product-form', pad: 30 };
    },
  },
  'help-ticket': {
    alt: 'A support ticket open beside the chat, with its number and an answer from support',
    query: 'signedin=1',
    steps: [
      { text: 'Your ticket’s number. Click it to open the ticket’s page.', at: 'aside.ticket-panel .ticket-number' },
      { text: 'Support’s answers show here, under what you wrote.', at: 'aside.ticket-panel .ticket-line:not(.mine)' },
      { text: 'Write here to answer.', at: 'aside.ticket-panel textarea.ticket-box' },
    ],
    run: async ({ page }) => {
      // The picture's own shape, so the panel's message box is in it.
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      await page.evaluate(async () => (await import('/src/chat.ts')).startHelp((await import('/src/app.ts')).selectedProject()));
      await page.locator('.help-offers').last().getByRole('button', { name: 'Create ticket' }).click();
      const panel = page.locator('aside.ticket-panel');
      await panel.locator('textarea.ticket-box').fill('I need support for inviting a teammate to my project');
      await panel.getByRole('button', { name: 'Create ticket' }).click();
      await panel.locator('.ticket-number').waitFor();
      await page.evaluate(async () => (await import('/src/supportTicket.ts')).refreshTicket());
      await panel.locator('.ticket-line:not(.mine)').waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'yoke-team-messages': {
    alt: 'A conversation with DROdio, the founder of Yoke, beside the chat',
    query: 'signedin=1&supportdm',
    steps: [
      { text: 'Answers show here, and in your Inbox.', at: '.support-dm-panel .support-dm-line:nth-last-child(1 of .support-dm-line)' },
      { text: 'Write your message here.', at: '.support-dm-panel textarea.support-dm-box' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      await page.evaluate(async () => (await import('/src/chat.ts')).startHelp((await import('/src/app.ts')).selectedProject()));
      await page.locator('.help-offers').last().getByRole('button', { name: 'Send DM' }).click();
      const panel = page.locator('.support-dm-panel');
      await panel.locator('.support-dm-line').nth(1).waitFor();
      await panel.locator('textarea.support-dm-box').waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'direct-messages': {
    alt: 'A direct message conversation with one person, beside the project chat',
    query: 'relay=up&people&dms',
    steps: [
      { text: 'Only the two of you see this conversation, and no agent does.', at: 'aside.dm-panel .dm-notice' },
      { text: 'Write here. Each message says Delivered once it reaches the other Mac.', at: 'aside.dm-panel textarea' },
    ],
    run: async ({ page }) => {
      await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
      await page.locator('section[aria-label="Direct messages"] .inbox-item').first().click();
      const panel = page.locator('aside.dm-panel');
      await panel.locator('.dm-line').first().waitFor();
      await panel.locator('textarea').fill('Looking now. I’ll send you my edits before standup.');
      // The panel runs the window's height; its compose area holds what the steps point at.
      return { selector: 'aside.dm-panel .dm-compose', pad: 24 };
    },
  },
  reactions: {
    alt: 'Reactions under a reply, with the reaction picker open',
    query: 'reactions',
    steps: [
      { text: 'A chip shows a reaction and who gave it. Press it to add or take back yours.', at: '[data-msg="01REACT#0"] .reaction-chip' },
      { text: 'Choose Add reaction to pick one.', at: '[data-msg="01REACT#0"] .reaction-add > summary' },
    ],
    run: async ({ page }) => {
      const reply = page.locator('[data-msg="01REACT#0"]');
      const picked = reply.getByRole('button', { name: 'React 🎉' });
      await page.locator('.thread-bar[data-thread="01REACT"]').click();
      // The thread's first polls redraw it, replacing this reply's node and closing a menu opened in it.
      // Open the picker until it stays open, and start again when a redraw takes the node mid-action.
      for (let tries = 0; tries <= 10 && !(await picked.isVisible()); tries++) {
        try {
          await reply.locator('.reaction-chip').first().waitFor();
          await bring(reply);
          await reply.hover();
          await reply.locator('.reaction-add > summary').click();
        } catch (e) {
          if (!/not attached|detached/i.test(e.message)) throw e;
        } finally {
          await page.waitForTimeout(1000);
        }
      }
      if (!(await picked.isVisible())) throw Error('The reaction picker did not stay open');
      return { selector: '[data-msg="01REACT#0"]', pad: 40 };
    },
  },
  'mention-people': {
    alt: 'The chat box’s @ list, offering the project’s people and groups',
    query: 'members=3&photos&calm&relay=up',
    steps: [
      { text: 'Type @ to mention a person in the project, not just an agent.', at: '.mentions li.mention-row[data-kind="people"]' },
      { text: '@all reaches everyone. @all-people and @all-agents reach just the people or just the agents.', at: '.mentions li:has-text("@all-people")' },
    ],
    run: async ({ page }) => {
      const text = page.locator('.vc-box .vc-text');
      await text.waitFor();
      await page.waitForTimeout(1500);
      await text.click();
      await text.pressSequentially('@');
      // The groups follow the people, past the People group's first rows.
      await page.locator('.mentions .mention-group:first-child .mention-more').dispatchEvent('mousedown');
      await page.locator('.mentions li:has-text("@all-agents")').waitFor();
      return { selector: '.mentions', pad: 24 };
    },
  },
  jobs: {
    alt: 'The Jobs dialog, with Marketing turned on, a lead, and a rule',
    steps: [
      { text: 'Turn on a job and choose its lead and the agents who work in it.', at: '[data-job="marketing"] select' },
      { text: 'Write the rules they follow. A rule with a check can stop work that breaks it.', at: '[data-job="marketing"] textarea' },
    ],
    run: async ({ page }) => {
      await page.evaluate(async () => {
        const { state } = await import('/src/app.ts');
        (await import('/src/components/dialogs.ts')).openJobs(state.selected);
      });
      const job = page.locator('.dialog .jobs-form [data-job="marketing"]');
      await job.waitFor();
      await job.getByLabel('Turn on Marketing').check();
      const lead = job.getByLabel('Marketing lead');
      const names = await lead.locator('option').evaluateAll((o) => o.map((x) => x.value).filter(Boolean));
      await lead.selectOption(names[0]);
      await job.getByLabel(` ${names[1]}`, { exact: true }).check();
      await job.getByRole('button', { name: 'Add rule' }).click();
      await job.getByLabel('Rule 1 words').fill('Only the copywriter writes marketing copy. If there isn’t one, hold the draft and ask the lead.');
      return { selector: '.dialog .jobs-form [data-job="marketing"]', pad: 24 };
    },
  },
  'settings-search': {
    alt: 'Settings search, with results for “voice”',
    steps: [
      { text: 'Type a setting’s name or what it does. ⌘F jumps here while Settings is open.', at: 'input[type=search][aria-label="Search settings"]' },
      { text: 'Choose a result to jump to that setting.', at: 'nav[aria-label="Settings search results"] a, nav[aria-label="Settings search results"] button' },
    ],
    run: async ({ page }) => {
      await settings(page, 'Autonomy');
      const search = page.getByRole('searchbox', { name: 'Search settings' });
      await search.fill('voice');
      const results = page.getByRole('navigation', { name: 'Settings search results' });
      await results.waitFor();
      return { selector: await frame(search.locator('xpath=ancestor::*[.//nav[@aria-label="Settings search results"]][1]')), pad: 16 };
    },
  },
  'task-assignee': {
    alt: 'A task’s panel, with a picker for who it’s assigned to',
    query: 'relay=up',
    steps: [
      { text: 'Each task shows who it’s assigned to.', at: '.drawer .task-assignee .assignee-label .arci-r' },
      { text: 'Type a name to pick someone, or choose Invite people to add someone new.', at: '.drawer .task-assignee .assignee-pick' },
    ],
    run: async ({ page }) => {
      await view(page, 'board');
      await page.locator('main.board .card:not(.epic-card)').first().click();
      // The panel redraws once the task loads, so a marked row can be replaced; frame it by class.
      await page.locator('.drawer .task-assignee .assignee-pick').waitFor();
      await settled(page, '.drawer .task-assignee');
      return { selector: '.drawer .task-assignee', pad: 120 };
    },
  },
  'build-deploy-shipped': {
    alt: 'The Discuss, Build, Ship and Use tabs in the top bar, with Chat and Sketch under Discuss',
    steps: [
      { text: 'Chat and Sketch sit under Discuss. Click either one to switch.', at: '.build-bar .discuss-views' },
      { text: 'Ship shows how this project ships.', at: ".app-bar .view-toggle > button[aria-label='Ship']" },
      { text: 'Use lists what your projects have deployed.', at: ".app-bar .view-toggle > button[aria-label='Use']" },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      return { selector: '.window', pad: 0 };
    },
  },
  'memory-sidebar': {
    alt: 'Memory in the sidebar, just above Search, with Memory open beside it',
    steps: [
      { text: 'Click Memory, or press ⌘⇧M, to open it.', at: "nav.side button.add[aria-current='page']" },
      { text: 'It shows what this project’s chat decided and remembered.', at: '.mem-timeline .mem-text' },
    ],
    run: async ({ page }) => {
      await page.locator('nav.side button.add').filter({ hasText: /^Memory$/ }).click();
      await page.locator('main').getByText(/^(Loading|Reading the chat)…$/).first().waitFor({ state: 'hidden' });
      return { selector: "nav.side button.add[aria-current='page']", pad: 380 };
    },
  },
  'share-project': {
    alt: 'Share this Project: who to invite and as what, and the links made so far',
    query: 'relay=up',
    steps: [
      { text: 'Pick what they can do, then press Copy secret link.', at: '.share-create' },
      { text: 'Anyone who opens the link joins with that role.', at: '.share-invite.active .share-invite-title' },
      { text: 'Press the trash button to stop a link working.', at: '.share-invite.active .share-revoke' },
    ],
    run: async ({ page }) => {
      await page.locator('.side button.people-invite').click();
      await page.locator('.share').getByRole('button', { name: 'Copy secret link' }).click();
      await openHistory(page);
      await page.locator('.share-invite.active').waitFor();
      return { selector: '.share', pad: 20 };
    },
  },
  'go-back': {
    alt: 'The keyboard shortcuts list, with Back on ⌘←',
    steps: [
      // The sheet is drawn again on every redraw of the app, so the row is found by its text, not a mark.
      { text: 'Press ⌘← to go back, for example from a message to the task you came from.', at: '.shortcut-sheet dt:text-is("Back")' },
      { text: 'Press ⌘/ any time to see every shortcut.', at: '.shortcut-sheet h2' },
    ],
    run: async ({ page }) => {
      await page.keyboard.press('Meta+/');
      return { selector: '.shortcut-sheet' };
    },
  },
  'switch-accounts': {
    alt: 'Settings → Usage limits, choosing when running agents move to another account',
    steps: [
      { text: 'Pick how full an account gets before its running agents move, or turn this off.', at: "select[name='switch_at']" },
      { text: 'Agents move only to another of your own accounts.', at: '[data-release-frame] label' },
    ],
    run: async ({ page }) => ({ selector: await frame(await settings(page, 'Usage limits')) }),
  },
  library: {
    alt: 'The Library: files, pasted text, links and voice recordings kept for this project',
    query: 'library=demo',
    steps: [
      { text: 'Add a file, paste some text, add a link or record audio.', at: '.lib-adders' },
      { text: 'Everything you add is listed here, newest first.', at: 'main.library .lib-item .lib-name' },
    ],
    run: async ({ page }) => {
      await page.locator('nav.side').getByRole('button', { name: 'Library', exact: true }).click();
      await page.locator('main.library .lib-item').first().waitFor();
      return { selector: 'main.library', pad: 0 };
    },
  },
  'library-pills': {
    alt: 'A Library item named in a chat message, shown as a pill',
    query: 'library=demo',
    steps: [
      { text: 'Add a Library item to your message, and it shows as a pill.', at: '[data-release-frame] .lib-pill' },
      { text: 'Click the pill to open the item in the Library.', at: '[data-release-frame] .lib-pill-title' },
    ],
    run: async ({ page }) => {
      await page.locator('nav.side').getByRole('button', { name: 'Library', exact: true }).click();
      const first = page.locator('main.library .lib-item').first();
      await first.waitFor();
      await first.getByRole('button', { name: /^Add .* to the chat$/ }).click();
      const box = page.locator('.composer-wrap .vc-text');
      await box.waitFor();
      await box.press('End');
      await box.pressSequentially('Use this for the landing page.');
      await page.locator('.vc-send').click();
      const sent = page.locator('.msg.me').filter({ hasText: 'Use this for the landing page.' }).last();
      await sent.locator('.lib-pill').waitFor();
      return { selector: await frame(sent) };
    },
  },
  'paste-pill': {
    alt: 'A long paste in the message box, shown as a pill',
    steps: [
      { text: 'Paste something long and it becomes a pill, so your message stays readable.', at: '.composer-wrap .paste-pill' },
      { text: 'Open it to read the text, or copy it.', at: '.composer-wrap .paste-pill .paste-open' },
    ],
    run: async ({ page }) => {
      const box = page.locator('.composer-wrap .vc-text');
      await box.waitFor();
      await box.click();
      await box.fill('Can you turn these notes into tasks?');
      const notes = ['Notes from Tuesday’s user interviews', '', ...Array.from({ length: 14 }, (_, i) => `- Finding ${i + 1}: people want to see progress without opening each task.`)].join('\n');
      await box.evaluate((el, text) => {
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      }, notes);
      await page.locator('.composer-wrap .paste-pill').waitFor();
      return { selector: '.composer-wrap', pad: 24 };
    },
  },
  shipped: {
    alt: 'Shipped: what each project has deployed, with a picture of each',
    steps: [
      { text: 'Each tile is something one of your projects has deployed, with a picture of it.', at: '.shipped-tile img.shipped-thumb' },
      { text: 'Open one to see its details and go to it.', at: '.shipped-tile .shipped-open' },
    ],
    run: async ({ page }) => {
      await view(page, 'shipped');
      await page.locator('.shipped-tile img.shipped-thumb').first().waitFor();
      return { selector: 'main.shipped', pad: 0 };
    },
  },
  steer: {
    alt: 'A message typed into a busy agent’s work with Option+Enter',
    steps: [
      { text: 'Write to a busy agent and press ⌥↩ to steer it now, instead of waiting for it to finish.', at: 'main.chat .msg.me:has(+ .steered) .bubble' },
      { text: 'Yoke shows that your words went into its current work.', at: 'main.chat .steered' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      const box = page.locator('.composer-wrap .vc-text');
      await box.waitFor();
      await box.click();
      await box.fill('@app Use the brand colours from the style guide, not the defaults.');
      await page.keyboard.press('Escape');
      await box.press('Alt+Enter');
      await page.locator('main.chat .steered').last().waitFor();
      // The chat redraws after a send, so frame by class: the steered message, with its note below.
      return { selector: 'main.chat .msg.me:has(+ .steered)', pad: 70 };
    },
  },
  'agents-rows': {
    alt: 'The Agents panel: one row per agent, with a caret to open it',
    steps: [
      { text: 'Each agent is one row. Click its caret to see what it’s doing today.', at: 'aside.panel .agent .caret[aria-expanded="true"]' },
      { text: 'Closed rows stay short, so you see every agent at once.', at: 'aside.panel .agent:has(.caret[aria-expanded="false"]) .caret' },
    ],
    run: async ({ page }) => {
      const panel = page.locator('aside.panel');
      await panel.locator('.agent .caret').first().waitFor();
      await panel.locator('.agent.busy').first().locator('.caret').click();
      await panel.locator('.caret[aria-expanded="true"]').waitFor();
      return { selector: 'aside.panel ul.agents', pad: 16 };
    },
  },
  attachments: {
    alt: 'Attachments in the message box, shown as thumbnails',
    query: 'attach',
    steps: [
      { text: 'Attached files show as thumbnails.', at: '.composer-wrap .attach-tile:not(.pdf)' },
      { text: 'Click a thumbnail to open it in a viewer.', at: '.composer-wrap .attach-tile.pdf' },
    ],
    run: async ({ page }) => {
      const tiles = page.locator('.composer-wrap .attach-tile');
      await tiles.nth(1).waitFor();
      await page.waitForFunction(() => !document.querySelector('.composer-wrap .attach-tile.loading'));
      for (const img of await page.locator('.composer-wrap .attach-thumb').all()) await img.evaluate((el) => el.decode?.().catch(() => {}));
      return { selector: '.composer-wrap', pad: 24 };
    },
  },
  'capture-anywhere': {
    alt: 'A screenshot taken with Command-Shift-2, attached to the message box',
    steps: [
      { text: 'Press ⌘⇧2 in any app and drag out part of the screen.', at: '.composer-wrap .attach-tile' },
      { text: 'The screenshot lands in this project’s message box.', at: '.composer-wrap .vc-text' },
    ],
    run: async ({ page }) => {
      await page.locator('.composer-wrap .vc-text').waitFor();
      await page.evaluate(() => window.__captureAnywhere());
      await page.locator('.composer-wrap .attach-thumb').waitFor();
      return { selector: '.composer-wrap', pad: 24 };
    },
  },
  'agent-model': {
    alt: 'Add agents, with the new agent’s model and effort',
    steps: [
      { text: 'Choose the new agent’s model.', at: '[role="dialog"][aria-label="Add agents to Yoke"] select[aria-label="Model"]' },
      { text: 'And how much effort it puts into each answer.', at: '[role="dialog"][aria-label="Add agents to Yoke"] select[aria-label="Effort"]' },
    ],
    run: async ({ page }) => {
      await page.locator('.panel-add-agent').click();
      const dialog = page.getByRole('dialog', { name: 'Add agents' });
      await dialog.locator('.where-here').click();
      await dialog.locator('.type-tile', { hasText: 'Claude' }).first().click();
      const model = dialog.getByLabel('Model', { exact: true });
      await model.locator('option[value="opus"]').waitFor({ state: 'attached' });
      await model.selectOption('opus');
      await dialog.getByLabel('Effort', { exact: true }).selectOption('high');
      await dialog.locator('select[aria-label="Effort"] option[value="high"]:checked').waitFor({ state: 'attached' });
      // The dialog redraws as the choices load, so frame it by role rather than marking it.
      return { selector: '[role="dialog"][aria-label="Add agents to Yoke"]', pad: 0 };
    },
  },
  'account-usage': {
    alt: 'Settings → Accounts, with each account’s usage and monthly spend',
    query: 'accounts&spend=82',
    steps: [
      { text: 'The bar shows how much of the limit is used, and when it resets.', at: `${FIRST_ACCOUNT} .meter .bar` },
      { text: 'Monthly spend shows how close the account is to its cap.', at: `${FIRST_ACCOUNT} .spend` },
    ],
    run: async ({ page }) => {
      await settings(page, 'Accounts');
      // Settings draws its cards again when each account's limits have been read.
      await settled(page, FIRST_ACCOUNT);
      return { selector: FIRST_ACCOUNT };
    },
  },
  'chat-search': {
    alt: 'Command-K finding a past chat message',
    steps: [
      { text: 'Press ⌘K and type a few words from something said in a chat.', at: '.command-palette [role="combobox"]' },
      { text: 'Pick a message to open its chat right at it.', at: '.command-results [aria-label="Messages"] .command-option' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      await page.keyboard.press('Meta+k');
      await page.locator('.command-palette [role="combobox"]').fill('fresher ranking');
      await page.locator('.command-results [aria-label="Messages"] .command-option').first().waitFor();
      return { selector: '.command-palette', pad: 0 };
    },
  },
  'account-menu': {
    alt: 'The account menu at the bottom of the sidebar',
    steps: [
      { text: 'Click your name at the bottom of the sidebar for Settings and What’s new.', at: ".account-menu [role=menuitem]:text-is('Settings')" },
      { text: 'Check for updates from the same menu.', at: ".account-menu [role=menuitem]:text-is('Check for updates')" },
    ],
    run: async ({ page }) => {
      await page.locator('nav.side .account button.account-row').click();
      await page.locator('.account-menu [role=menuitem]').first().waitFor();
      return { selector: '.account-menu', pad: 60 };
    },
  },
  'library-undo': {
    alt: 'The Library after a removal, with Undo',
    query: 'library=demo',
    steps: [
      { text: 'Removed something by mistake? Press Undo.', at: 'main.library .lib-undo' },
      { text: 'Press it again for the one before: every removal from the last day comes back.', at: 'main.library .lib-status' },
    ],
    run: async ({ page }) => {
      await page.locator('nav.side').getByRole('button', { name: 'Library', exact: true }).click();
      await page.locator('main.library .lib-item').first().waitFor();
      await page.locator('main.library .lib-item .lib-remove').first().click();
      await page.locator('main.library .lib-undo').waitFor();
      return { selector: 'main.library', pad: 0 };
    },
  },
  'library-open': {
    alt: 'A stored Library file with Open and Download',
    query: 'library=demo',
    steps: [
      { text: 'Open a stored file in its own app on your Mac.', at: '[data-release-frame] button[aria-label^="Open "]' },
      { text: 'Download saves a copy in Downloads and shows it in Finder.', at: '[data-release-frame] button[aria-label^="Download "]' },
    ],
    run: async ({ page }) => {
      await page.locator('nav.side').getByRole('button', { name: 'Library', exact: true }).click();
      const item = page.locator('main.library .lib-item:has(button[aria-label^="Download "])').first();
      await item.waitFor();
      await item.hover();
      return { selector: await frame(item), pad: 24 };
    },
  },
  'autonomy-instructions': {
    alt: 'Settings → Autonomy, with the agent instructions for the chosen level',
    steps: [
      { text: 'Read and edit what agents are told at the level you picked.', at: 'textarea[name="autonomy-instructions"]' },
      { text: 'Go back to Yoke’s own wording any time.', at: "button:text-is('Use Yoke’s wording'), button:text-is(\"Use Yoke's wording\")" },
    ],
    run: async ({ page }) => {
      await settings(page, 'Autonomy');
      const text = page.locator('textarea[name="autonomy-instructions"]');
      await text.waitFor();
      await bring(text);
      return { selector: 'section.autonomy', pad: 0 };
    },
  },
  interrupt: {
    alt: 'Interrupt beside a message a busy agent is working on',
    steps: [
      { text: 'Press Interrupt on your message to stop that agent’s current turn.', at: "main.chat .interrupt.confirm button:text-is('Interrupt')" },
      { text: 'Yoke says what stops and asks before it does.', at: 'main.chat .interrupt.confirm' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      const box = page.locator('.composer-wrap .vc-text');
      await box.waitFor();
      await box.click();
      await box.fill('@mock rerun the flaky test');
      await page.keyboard.press('Escape');
      await box.press('Enter');
      await page.locator('main.chat .working .interrupt').last().getByRole('button', { name: 'Interrupt' }).click();
      await page.locator('main.chat .interrupt.confirm').last().waitFor();
      // The chat redraws while the agent works, so frame by class: the note under the message.
      return { selector: 'main.chat .working:has(.interrupt.confirm)', pad: 80 };
    },
  },
  'picture-names': {
    alt: 'Pictures in a sent message, each with its file name',
    query: 'attach',
    steps: [
      { text: 'Each picture you send shows its file name.', at: '[data-release-frame] button.attach-caption' },
      { text: 'On the owner’s Mac, click the name to show the file in Finder.', at: '[data-release-frame] .attach-tile' },
    ],
    run: async ({ page }) => {
      const box = page.locator('.composer-wrap');
      await box.locator('.attach-tile').nth(1).waitFor();
      await page.waitForFunction(() => !document.querySelector('.composer-wrap .attach-tile.loading'));
      await box.locator('.vc-text').fill('Here is the review deck and what I see on screen.');
      await box.locator('.vc-text').press('Enter');
      const sent = page.locator('main.chat .msg.me').last();
      await sent.locator('.attach-strip.sent .attach-tile').nth(1).waitFor({ timeout: 10000 });
      for (const img of await sent.locator('img').all()) await img.evaluate((el) => el.decode?.().catch(() => {}));
      await bring(sent);
      return { selector: await frame(sent) };
    },
  },
  'share-copy': {
    alt: 'Share this Project: a secret link in Invite history, with its copy button',
    query: 'relay=up',
    steps: [
      { text: 'Press the copy button beside a link to copy it again; a check shows it worked.', at: '.share-invite.active .share-copied, .share-invite.active .share-copy' },
      { text: 'Each link shows who joined with it. The trash button stops it working.', at: '.share-invite.active .share-revoke' },
    ],
    run: async ({ page }) => {
      await page.locator('.side button.people-invite').click();
      await page.locator('.share').getByRole('button', { name: 'Copy secret link' }).click();
      await openHistory(page);
      await page.locator('.share-invite.active').waitFor();
      // Creating a link copies it: the button shows its check, then the copy icon again.
      await page.locator('.share-invite.active').locator('.share-copied, .share-copy').first().waitFor();
      await settled(page, '.share-invite.active');
      await page.mouse.move(0, 0);
      return { selector: '.share', pad: 20 };
    },
  },
  'library-guests': {
    alt: 'A guest’s view of a shared project’s Library',
    query: 'library=demo&mode=guest',
    steps: [
      { text: 'Guests now see the project’s Library. It stays on the owner’s Mac.', at: 'main.library .lib-guest' },
      { text: 'Admins and Collaborators can add to it; Viewers can look.', at: 'main.library .lib-adders' },
    ],
    run: async ({ page }) => {
      await page.locator('nav.side').getByRole('button', { name: 'Library', exact: true }).click();
      await page.locator('main.library .lib-item').first().waitFor();
      return { selector: 'main.library', pad: 0 };
    },
  },
  'inbox': {
    alt: 'The Inbox: two questions waiting for an answer, and a new reply',
    query: 'asks&agentactivity',
    steps: [
      { text: 'Inbox counts what waits for you in every project. Click it to see the list.', at: '.inbox-badge' },
      { text: 'Click an item to open that message in its chat.', at: 'main.inbox .inbox-item .inbox-text' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 960, height: 540 });
      // From the Board: the chat on screen would be read again as soon as it's drawn.
      await view(page, 'board');
      await unread(page);
      await page.getByRole('button', { name: /^Inbox/ }).click();
      for (const name of ['Needs you', 'New in your threads']) await page.getByRole('region', { name }).getByRole('button').first().waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'sidebar-unread': {
    alt: 'The Agents panel, with Add agents and the count of agents by its heading',
    query: 'agentactivity',
    steps: [
      { text: 'The button by Agents adds agents to the project.', at: 'aside.panel > .panel-head .panel-add-agent' },
      { text: 'Beside it, the count of the project’s agents, working and idle.', at: 'aside.panel > .panel-head > .agent-counts' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      await unread(page);
      await page.locator('aside.panel > .panel-head > .agent-counts').waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'message-actions': {
    alt: 'A chat message with Reply beside Copy, and its ⋯ menu open',
    steps: [
      { text: 'Reply is its own button now, right after Copy.', at: '.msg:has(.msg-menu[open]) .message-reply' },
      { text: 'Open ⋯ to draft the message in Grok or Codex.', at: '.msg-menu[open] .items .draft-label' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      // Until the tasks load, a message shows a task's raw id where its pill goes.
      await page.locator('main.chat .msg .task-id-pill').first().waitFor();
      const reply = page.locator('main.chat .msg:not(.them):not(.progress):not(:has(.message-media)):has(.msg-menu)').last();
      await reply.hover();
      await reply.locator('.msg-menu .more').click();
      await page.locator('.msg-menu[open] .items .draft-label').waitFor();
      return { selector: 'main.chat .msg:has(.msg-menu[open])', pad: 24 };
    },
  },
  'keep-in-library': {
    alt: 'A file sent in the chat, with the Library icon that keeps it',
    query: 'attach',
    steps: [
      { text: 'Point at a file you sent and press its Library icon.', at: 'main.chat .msg.me .attach-tile .lib-keep' },
      { text: 'A copy stays in the project’s Library. Agents’ replies have the same icon.', at: 'main.chat .msg.me .attach-strip.sent' },
    ],
    run: async ({ page }) => {
      const box = page.locator('.composer-wrap');
      await box.locator('.attach-tile').nth(1).waitFor();
      await page.waitForFunction(() => !document.querySelector('.composer-wrap .attach-tile.loading'));
      await box.locator('.vc-text').fill('Here is the review deck and what I see on screen.');
      await box.locator('.vc-text').press('Enter');
      const sent = page.locator('main.chat .msg.me').last();
      const tile = sent.locator('.attach-strip.sent .attach-tile').first();
      await tile.waitFor({ timeout: 10000 });
      for (const img of await sent.locator('img').all()) await img.evaluate((el) => el.decode?.().catch(() => {}));
      await bring(sent);
      await tile.hover();
      const keep = tile.locator('.lib-keep');
      await keep.hover();
      // It fades in: wait until it's solid.
      await page.waitForFunction((el) => {
        for (let e = el; e && !e.matches('.msg'); e = e.parentElement) if (getComputedStyle(e).opacity !== '1') return false;
        return true;
      }, await keep.elementHandle());
      return { selector: 'main.chat .msg.me:has(.attach-strip.sent)', pad: 24 };
    },
  },
  'task-people': {
    alt: 'A task’s page, with who is Accountable, Responsible, Consulted and Informed',
    steps: [
      { text: 'Accountable is always a person. Responsible is whoever is doing it.', at: '.drawer .accountable-label .arci-chip' },
      { text: 'Add people or agents to Consult and Inform.', at: '.drawer .arci-consulted .arci-row-value' },
    ],
    run: async ({ page }) => {
      await view(page, 'board');
      await page.locator('main.board [data-bead="srch-43"]').click();
      await page.locator('.drawer .assignee-label .task-people-picker').waitFor();
      await page.locator('.drawer').getByRole('combobox', { name: 'Consulted', exact: true }).waitFor();
      await settled(page, '.drawer .arci-rows');
      return { selector: '.drawer .arci-rows', pad: 90 };
    },
  },
  'task-page': {
    alt: 'A task’s page at its details: a High risk chip, who is on it, and Details and Chat to go between them and its chat',
    steps: [
      { text: 'The chip says it’s the risk. Point at it to see what that level means.', at: '.drawer .risk-pill' },
      { text: 'Press Chat for its newest message. The chat fills the page, with the message box always under it.', at: '.drawer .task-places [data-place="Chat"]' },
    ],
    run: async ({ page }) => {
      await view(page, 'board');
      await page.locator('main.board [data-bead="srch-42"]').click();
      await page.locator('.drawer .task-compose .vc-send').waitFor();
      // The page opens at its newest message.
      await page.locator('.drawer .task-places').getByRole('button', { name: 'Details' }).click();
      await settled(page, '.drawer');
      return { selector: '.drawer', pad: 0 };
    },
  },
  'task-layers': {
    alt: 'A task’s page: a large title, its description under it, a quiet column of properties on the right, and Details and Chat above them',
    steps: [
      { text: 'The title has a line of its own, with what the task says under it.', at: '.drawer .task-title' },
      { text: 'Status, priority, size and risk sit in a quiet column, one to a line.', at: '.drawer .task-side .task-state' },
      { text: 'Who’s Accountable, Responsible, Consulted and Informed is below them.', at: '.drawer .task-side .arci-rows' },
      { text: 'The chat runs under both. Press Chat to go to its newest message.', at: '.drawer .task-places [data-place="Chat"]' },
    ],
    run: async ({ page }) => {
      // The properties get their column only in a panel at least 620 px wide and a window 720 px high.
      await page.setViewportSize({ width: 1440, height: 810 });
      // The mock's task has no description of its own.
      await page.evaluate(async () => {
        const { HOOLI_BEADS } = await import('/dev/memoryFixture.ts');
        HOOLI_BEADS.find((b) => b.id === 'srch-42').description = 'Newer pages should come first when two match a search equally well.\n\nWeigh each page by its age, behind the freshness flag, so we can turn it off without a release.';
      });
      await view(page, 'board');
      await page.locator('main.board [data-bead="srch-42"]').click();
      await page.locator('.drawer[data-wide] .task-compose .vc-send').waitFor();
      // The page opens at its newest message.
      await page.locator('.drawer .task-places').getByRole('button', { name: 'Details' }).click();
      await settled(page, '.drawer[data-wide]');
      return { selector: '.drawer', pad: 0 };
    },
  },
  'latest-pictures': {
    alt: 'Latest pictures beside the chat: the newest picture each agent saved of what it’s building, with its task and a Write to link',
    query: 'people=1',
    steps: [
      { text: 'Each agent’s newest picture of its work, and how old it is. Click one to see it large.', at: '.side-panel .picture-open' },
      { text: 'The agent’s own words about it, with the task it’s for.', at: '.side-panel .picture-words' },
      { text: 'Going the wrong way? Write to the agent from here.', at: '.side-panel .picture-foot .link' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 720 });
      // The mock's own pictures are plain blocks, and only in its first project.
      await page.evaluate(() => {
        const draw = (paint) => {
          const c = document.createElement('canvas');
          c.width = 960; c.height = 500;
          const g = c.getContext('2d');
          const box = (fill, x, y, w, high, round = 0) => { g.fillStyle = fill; g.beginPath(); g.roundRect(x, y, w, high, round); g.fill(); };
          const say = (words, x, y, size, fill, weight = 400) => { g.fillStyle = fill; g.font = `${weight} ${size}px -apple-system, system-ui, sans-serif`; g.fillText(words, x, y); };
          box('#fff', 0, 0, 960, 500);
          paint(box, say);
          return c.toDataURL('image/png');
        };
        const results = draw((box, say) => {
          say('Hooli', 48, 72, 36, '#1d4ed8', 700);
          box('#eef2f7', 180, 32, 720, 58, 29);
          say('city marathon route', 212, 70, 26, '#1f2937');
          [['Marathon route changes for Sunday', 'Updated 2 hours ago'], ['Road closures and start times', 'Updated yesterday'], ['Last year’s marathon route', 'Updated 11 months ago']].forEach(([title, when], i) => {
            const y = 160 + i * 128;
            say(title, 48, y, 32, '#1d4ed8', 600);
            say(when, 48, y + 38, 24, '#15803d');
            box('#e5e7eb', 48, y + 56, 700 - i * 60, 12, 6);
          });
        });
        const chart = draw((box, say) => {
          say('Clicks on pages under a week old', 48, 72, 34, '#111827', 700);
          [['Flag off', 210, '#94a3b8'], ['Flag on', 310, '#1d4ed8']].forEach(([label, high, fill], i) => {
            box(fill, 190 + i * 330, 420 - high, 220, high, 8);
            say(label, 250 + i * 330, 466, 28, '#374151');
          });
          box('#d1d5db', 48, 420, 864, 3);
        });
        const at = Date.now();
        const saved = [
          { agent: 'ranker', at: at - 3 * 60_000, words: 'Search results with the newest pages first', image: results },
          { agent: 'tests', at: at - 11 * 60_000, words: 'The freshness flag off and on', image: chart },
        ];
        const ipc = window.__TAURI_INTERNALS__, mock = ipc.invoke.bind(ipc);
        ipc.invoke = async (cmd, ...rest) => (cmd === 'progress_pictures'
          ? saved.map(({ agent, at, words, image }) => ({ agent, at, stamp: String(at), new: { words, image } }))
          : mock(cmd, ...rest));
      });
      await view(page, 'chat');
      await page.locator('.panel-head .panel-pictures').click();
      await page.locator('.side-panel[data-panel="pictures"] .picture').nth(1).waitFor();
      await settled(page, '.side-panel[data-panel="pictures"] .picture-foot');
      return { selector: '.window', pad: 0 };
    },
  },
  'agents-not-running': {
    alt: 'The Agents panel when a project’s agents aren’t running, with File a ticket and Troubleshoot in Claude Code',
    query: 'restart=off',
    steps: [
      { text: 'Sends a report to Yoke’s support.', at: '.restart-chat .restart-acts .btn.primary' },
      { text: 'Gives you one text to paste into Claude Code in Terminal.', at: '.restart-chat .restart-acts .btn:not(.primary)' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      await page.locator('.restart-chat .restart-acts').waitFor();
      await settled(page, '.restart-chat');
      return { selector: '.window', pad: 0 };
    },
  },
  'person-card': {
    alt: 'A person’s card over the chat: a larger picture, their name and a Message button',
    query: 'signedin=1&silent=1&update=none&relay=up&people&dms&personpanel&photos',
    steps: [
      { text: 'Rest your pointer on a name or picture to see who it is.', at: '.person-card .person-card-name' },
      { text: 'Write to them from here.', at: '.person-card button' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      const pill = page.locator('.msg .who .person-pill', { hasText: 'Priya Nair' }).last();
      await pill.waitFor({ timeout: 15_000 });
      await bring(pill);
      await pill.hover();
      await page.locator('.person-card .face').waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'send-dm-to': {
    alt: 'A direct message from Help, with To choosing who it goes to',
    query: 'signedin=1&update=none&relay=up&members=2',
    steps: [
      { text: 'Choose someone on the Yoke team, someone in your projects, or yourself.', at: '.dm-panel .dm-to-list' },
      { text: 'Write your message here.', at: '.dm-panel textarea' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      // Until the project's agents are read, Help opens the report form instead.
      await page.locator('aside.panel .agent-pill, aside.panel .task-id-pill').first().waitFor();
      await page.locator('nav.side').getByRole('button', { name: 'Help', exact: true }).click();
      await page.locator('.help-offers').last().getByRole('button', { name: 'Send DM' }).click();
      const panel = page.locator('.dm-panel');
      await panel.locator('.dm-to-list').selectOption({ label: 'Yourself' });
      await panel.locator('textarea').fill('Ask about the Friday release.');
      return { selector: '.window', pad: 0 };
    },
  },
  'audit-log': {
    alt: 'A task’s page with its audit log open above its chat',
    query: 'people=1',
    steps: [
      { text: 'Open Audit log, above the chat, to see what was done and when.', at: '.drawer .task-audit summary' },
      { text: 'It keeps agents’ progress notes and each change of who’s Accountable.', at: '.drawer .task-audit .audit-list li .text' },
    ],
    run: async ({ page }) => {
      await hostNamed(page, 'Ana Lee');
      // An agent's progress note on the task, then the host's change of who is Accountable.
      await page.evaluate(async () => {
        const { state } = await import('/src/app.ts');
        const ipc = window.__TAURI_INTERNALS__, mock = ipc.invoke.bind(ipc);
        await mock('accountable_set', { id: state.selected, bead: 'srch-42', name: 'Priya Nair' });
        ipc.invoke = async (cmd, ...rest) => {
          const answer = await mock(cmd, ...rest);
          if (cmd === 'accountable_history') return answer.map((c) => ({ ...c, by: 'Ana Lee', before: 'Ana Lee' }));
          if (cmd !== 'bead_show') return answer;
          const note = { author: 'ranker', text: 'Log: Fresher pages rank first, behind the flag. Tests pass.', created_at: new Date(Date.now() - 3_600_000).toISOString() };
          return { ...answer, comments: [...answer.comments, note] };
        };
      });
      await view(page, 'board');
      await page.locator('main.board [data-bead="srch-42"]').click();
      const log = page.locator('.drawer .task-audit');
      await log.locator('summary').click();
      await log.getByText('Made Priya Nair Accountable').waitFor();
      await settled(page, '.drawer .task-audit .audit-list li:last-child');
      return { selector: '.drawer .task-audit', pad: 120 };
    },
  },
  'responsible-first': {
    alt: 'A task nobody is Responsible for, with Start now',
    steps: [
      { text: 'Pick who is Responsible, and the task can go In progress.', at: '.drawer .assignee-pick' },
      { text: 'Or press Start now to ask the Concierge to assign an agent.', at: '.drawer .start-task' },
    ],
    run: async ({ page }) => {
      await view(page, 'board');
      await page.locator('main.board [data-bead="srch-52"]').click();
      await page.locator('.drawer .start-task').waitFor();
      // The panel redraws once the task loads, so frame it by class, once it holds still.
      await settled(page, '.drawer .task-assignee');
      return { selector: '.drawer .task-assignee', pad: 120 };
    },
  },
  'arci-letters': {
    alt: 'An agent’s reply with a coloured letter beside each person it names',
    query: 'arci',
    steps: [
      { text: 'Each letter says why that person is named: here, A for Accountable.', at: '.thread-panel .arci' },
      { text: 'Point at a letter to read what it stands for.', at: '.thread-panel .arci[title="Informed"]' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      await page.locator('.thread-bar[data-thread="01ARCI"]').click();
      const reply = page.locator('.thread-panel .msg:has(.arci)').last();
      await reply.waitFor();
      await bring(reply);
      return { selector: '.thread-panel .msg:has(.arci)', pad: 60 };
    },
  },
  'not-picked-up': {
    alt: 'A note in the chat that an agent hasn’t picked up a message',
    query: 'notpickedup',
    steps: [
      { text: 'After 5 minutes with no other work ahead of it, the chat says your message hasn’t been picked up, and why.', at: 'main.chat .msg.agent-needs-you:has-text("Not picked up") p' },
      { text: 'It’s marked Needs you, so you can look at that agent or ask another one.', at: 'main.chat .msg.agent-needs-you:has-text("Not picked up") .agent-needs-label' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      const note = page.locator('main.chat .msg.agent-needs-you').filter({ hasText: 'Not picked up' }).last();
      await note.waitFor();
      // The chat draws its notes anew as it loads, which can detach one being scrolled to or measured.
      await settled(page, 'main.chat .msg.agent-needs-you');
      await bring(note);
      return { selector: 'main.chat .msg.agent-needs-you:has-text("Not picked up") >> nth=-1', pad: 60 };
    },
  },
  'ask-progress': {
    alt: 'A line under your message that says how far its tasks have got',
    query: 'filed',
    steps: [
      { text: 'Once your message is filed as tasks, this line says how far they’ve got.', at: 'main.chat .work-state' },
      { text: 'Click a task’s pill to open the task.', at: 'main.chat .working.filed .task-id-pill' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      const line = page.locator('main.chat .work-state').last();
      await line.waitFor();
      await bring(line);
      return { selector: await frame(line), pad: 120 };
    },
  },
  people: {
    alt: 'The People page: everyone in your projects, what they can do, and their agents',
    query: 'people=1',
    steps: [
      { text: 'Each person is listed with what they can do in each project.', at: 'main.directory .dir-roles li' },
      { text: 'Each has an inbox, and their agents are a click away on their page.', at: 'main.directory .dir-inbox' },
    ],
    run: async ({ page }) => {
      await hostNamed(page, 'Ana Lee');
      await page.locator('nav.side').getByRole('button', { name: 'People', exact: true }).click();
      await page.locator('main.directory .dir-person').nth(1).waitFor();
      return { selector: 'main.directory', pad: 0 };
    },
  },
  'library-edit': {
    alt: 'A Library item open for editing',
    query: 'library=demo',
    steps: [
      { text: 'Press an item’s pencil to rename it, or to change a text item’s words.', at: 'main.library .lib-item.editing .lib-title' },
      { text: 'Save it. Undo puts back what was there before.', at: 'main.library .lib-item.editing .lib-btn.primary' },
    ],
    run: async ({ page }) => {
      await page.locator('nav.side').getByRole('button', { name: 'Library', exact: true }).click();
      const text = page.locator('main.library .lib-item[data-kind=text]').first();
      await text.waitFor();
      await text.getByRole('button', { name: /^Edit / }).click();
      await page.locator('main.library .lib-item.editing textarea:enabled').waitFor();
      return { selector: 'main.library', pad: 0 };
    },
  },
  'waiting-to-join': {
    alt: 'A card in the project’s chat for someone waiting to join, with Admit and Remove',
    query: 'members=2&relay=up',
    steps: [
      { text: 'The project’s square turns red while someone waits for you to let them in.', at: 'nav.side .project-switch .mono.red' },
      { text: 'A card in its chat says who, and as what. Press Admit to let them in, or Remove.', at: 'main.chat .agent-prompt[aria-label$="is waiting to join"] .btn.primary' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 960, height: 540 });
      await view(page, 'chat');
      const card = page.locator('main.chat .agent-prompt[aria-label$="is waiting to join"]');
      await card.waitFor();
      await bring(card);
      return { selector: '.window', pad: 0 };
    },
  },
  'send-now': {
    alt: 'The voice countdown, with Return to send now',
    query: 'voice=1',
    steps: [
      { text: 'Stop talking, and Yoke counts down before it sends.', at: '.vc-state' },
      { text: 'Press Return to send it at once.', at: '.vc-hint kbd' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      // Stop the app's clock once the countdown after the recording's last words shows, so a slow Mac
      // can't run it out before the picture. An earlier countdown ends when the recording speaks again.
      await page.evaluate(() => {
        new MutationObserver((_, seen) => {
          if (!document.querySelector('.composer-wrap .vc-text')?.value.includes('like the old portrait')) return;
          if (!document.querySelector('.vc-listen[data-tone="counting"] .vc-hint kbd')) return;
          document.documentElement.dataset.clockHeld = '';
          const now = Date.now();
          Date.now = () => now;
          seen.disconnect();
        }).observe(document.body, { subtree: true, childList: true, attributes: true });
      });
      await page.locator('.vc [data-mode="speak"]').click();
      await page.locator('html[data-clock-held] .vc-listen[data-tone="counting"] .vc-hint kbd').waitFor({ timeout: 40000 });
      // The mock's recording is a line from a novel; show a request instead.
      await page.locator('.composer-wrap .vc-text').evaluate((el) => { el.value = 'Ship the new landing page today.'; });
      return { selector: '.composer-wrap', pad: 24 };
    },
  },
  'backlog-sweep': {
    alt: 'Settings → Idle agents, with the review of blocked tasks turned on',
    steps: [
      { text: 'Tick this, and the Concierge goes over blocked tasks and gives ready tasks to idle agents.', at: '[data-release-frame] input[name=backlog_sweep]' },
      { text: 'It covers projects with Keep improving on, and follows your Autonomy settings.', at: '[data-release-frame] label:has(input[name=backlog_sweep]) + .help' },
    ],
    run: async ({ page }) => {
      const section = await settings(page, 'Idle agents');
      await section.locator('input[name=backlog_sweep]').check();
      return { selector: await frame(section), pad: 24 };
    },
  },
  'automatic-staffing': {
    alt: 'Settings → Automatic staffing, turned on',
    steps: [
      { text: 'Turn it on, and Yoke adds agents when tasks are ready and a Mac has room.', at: '[data-release-frame] input[type=checkbox]' },
      { text: 'This line says what it did last, or why it’s paused.', at: '[data-release-frame] [role=status]' },
    ],
    run: async ({ page }) => {
      const section = await settings(page, 'Automatic staffing');
      await section.locator('input[type=checkbox]').check();
      await section.getByText('It waits for ready work').waitFor();
      return { selector: await frame(section), pad: 24 };
    },
  },
  'agent-pill': {
    alt: 'The Agents panel, with one agent’s row open',
    query: 'calm',
    steps: [
      { text: 'Click an agent’s icon or name to open its row.', at: 'aside.panel .agents > .agent button.agent-pill' },
      { text: 'In an open row, click the name to rename the agent.', at: 'aside.panel .agents > .agent span.agent-pill button.name' },
    ],
    run: async ({ page }) => {
      const panel = page.locator('aside.panel');
      await panel.locator('.agent.busy button.agent-pill').first().click();
      await panel.locator('.agent span.agent-pill').first().waitFor();
      return { selector: 'aside.panel ul.agents', pad: 16 };
    },
  },
  'remote-agents': {
    alt: 'Another Mac’s agents in the Agents panel, one of them open',
    query: 'remotecooks',
    steps: [
      { text: 'Your other Macs’ agents are listed under each Mac. Click one to open it.', at: 'aside.panel .remote-cooks .remote-cook.agent-child button.agent-pill' },
      { text: 'Open, it shows the agent’s task, and you can rename it.', at: 'aside.panel .remote-cooks .remote-cook span.agent-pill' },
    ],
    run: async ({ page }) => {
      const group = page.locator('aside.panel .remote-cooks');
      await group.locator('.remote-cook').first().waitFor();
      // The panel is drawn again as each Mac's agents and tasks are read.
      await settled(page, 'aside.panel .remote-cooks');
      await group.locator('.remote-cook.agent-child.busy button.agent-pill').first().click();
      await group.locator('.remote-cook span.agent-pill').first().waitFor();
      return { selector: 'aside.panel .remote-cooks', pad: 16 };
    },
  },
  'claude-pointer': {
    alt: 'Add agents, offering to write a CLAUDE.md that points at AGENTS.md',
    steps: [
      { text: 'Yoke says when a project’s folder has only AGENTS.md, which Claude agents don’t read.', at: '.claude-pointer .help' },
      { text: 'Press this to write a CLAUDE.md that points at it. Undo is in the project’s chat.', at: '.claude-pointer button' },
    ],
    run: async ({ page }) => {
      await page.locator('.panel-add-agent').click();
      const dialog = page.getByRole('dialog', { name: 'Add agents' });
      await dialog.locator('.where-here').click();
      await dialog.locator('.type-tile', { hasText: 'Claude' }).first().click();
      await dialog.getByRole('button', { name: 'Point CLAUDE.md at AGENTS.md' }).waitFor();
      return { selector: '[role="dialog"][aria-label="Add agents to Yoke"] .claude-pointer', pad: 120 };
    },
  },
  'inbox-card': {
    alt: 'An Inbox question open as a card, with the recommendation and Approve',
    query: 'asks',
    steps: [
      { text: 'Click an Inbox item: a card says what it needs from you, why, and what’s recommended.', at: '.inbox-card .inbox-card-part strong' },
      { text: 'The first button is the step it needs: here, Approve sends the answer. Show in the chat opens the question there.', at: '.inbox-card .inbox-card-actions button' },
    ],
    run: async ({ page }) => {
      await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
      const ask = page.locator("section[aria-label='Needs you'] .inbox-item").first();
      await ask.waitFor();
      await ask.click();
      await page.locator('.inbox-card .inbox-card-actions button').first().waitFor();
      return { selector: '.inbox-card', pad: 24 };
    },
  },
  'board-stuck': {
    alt: 'The Board’s In progress lane, each card saying when it last moved',
    steps: [
      { text: 'Each task in progress says when it was last updated.', at: 'main.board .lane-in_progress .card .card-age' },
      { text: 'Choose how long, and the lane keeps only the tasks quiet that long.', at: 'main.board button[name="filter-stale"]' },
    ],
    run: async ({ page }) => {
      await view(page, 'board');
      await page.locator('main.board .lane-in_progress .card .card-age').first().waitFor();
      await page.locator('main.board button[name="filter-stale"]').waitFor();
      return { selector: 'main.board', pad: 0 };
    },
  },
  'join-requests': {
    alt: 'Share’s People, with a request to join from a shared task and Admit',
    query: 'members=3&requests&photos&relay=up',
    steps: [
      { text: 'Someone who opened a shared item asked to join. It says which item.', at: '.share-person.request .share-person-role' },
      { text: 'Admit sends them an invite. Dismiss turns the request down. Each has Undo.', at: '.share-person.request button:text-is("Admit Lena Fischer")' },
    ],
    run: async ({ page }) => {
      await page.locator('.side button.people-invite').click();
      const dialog = page.getByRole('dialog', { name: /^Share the .+ project$/ });
      const request = dialog.locator('.share-person.request', { hasText: 'Lena Fischer' });
      await request.getByRole('button', { name: 'Admit Lena Fischer' }).waitFor();
      await settled(page, '.share-person.request');
      return { selector: '.share-person.request:has-text("Lena Fischer")', pad: 90 };
    },
  },
  'project-accountable': {
    alt: 'Project details, with who is Accountable for the whole project',
    query: 'members=3&relay=up',
    steps: [
      { text: 'One person answers for everything done in the project, agents’ work included.', at: 'main.chat .project-facts dt:text-is("Accountable")' },
      { text: 'You by default. Choose an Admin or Collaborator here instead.', at: 'main.chat .project-facts dd.project-accountable select, main.chat .project-facts .project-accountable select' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      const details = page.locator('main.chat details.project-facts');
      await details.waitFor();
      if (!(await details.evaluate((d) => d.open))) await details.locator('summary').click();
      await details.locator('.project-accountable select').waitFor();
      return { selector: 'main.chat details.project-facts dl.facts', pad: 24 };
    },
  },
  'sidebar-fold': {
    alt: 'The sidebar folded to its icons, with the Inbox bell and its count',
    query: 'asks',
    steps: [
      { text: 'Fold the sidebar to its icons. Point at one to see its name.', at: 'nav.side.collapsed .side-toggle' },
      { text: 'The Inbox is a bell, with how many things wait for you.', at: 'nav.side.collapsed .inbox-badge' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 960, height: 540 });
      await page.getByRole('button', { name: 'Collapse the sidebar' }).click();
      await page.locator('nav.side.collapsed .inbox-badge').waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'person-page': {
    alt: 'A person’s page: their roles, their agents and what they shipped',
    query: 'people&relay=up',
    steps: [
      { text: 'Click a name in People, or a person’s @mention, to open their page.', at: 'nav[aria-label="Breadcrumb"] [aria-current="page"]' },
      { text: 'It shows what they can do in each project and their agents.', at: 'main.person-page .dir-roles li' },
    ],
    run: async ({ page }) => {
      await hostNamed(page, 'Ana Lee');
      await page.locator('nav.side').getByRole('button', { name: 'People', exact: true }).click();
      const names = page.locator('main.directory .dir-person-name');
      await names.nth(1).waitFor();
      await names.nth(1).click();
      await page.locator('main.person-page .dir-roles li').first().waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'talk-key': {
    alt: 'Settings → Push to talk, with the key to hold',
    query: 'voice=1',
    steps: [
      { text: 'Push to talk now holds Fn (Globe) unless you choose another key.', at: 'section[aria-label="Push to talk"] select' },
      { text: 'Choose Fn, left ⌘, right ⌘ or right ⌥.', at: 'section[aria-label="Push to talk"] h2' },
    ],
    run: async ({ page }) => {
      const section = await settings(page, 'Push to talk');
      await section.getByLabel('Key to hold').waitFor();
      return { selector: 'section[aria-label="Push to talk"]', pad: 24 };
    },
  },
  'move-live': {
    alt: 'Share, for a project shared through Yoke’s test server, with Move sharing to the live server',
    query: 'signedin=1&relay=up&testserver',
    steps: [
      { text: 'A project shared on the test server says so in Share.', at: '.room-note:has(button:text-is("Move sharing to the live server"))' },
      { text: 'Move sharing to the live server. Everyone you let in keeps their access, with no new link. The project’s tasks and chat stay on your Mac.', at: '.room-note button:text-is("Move sharing to the live server")' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      await page.locator('.side button.people-invite').click();
      const note = page.locator('.room-note').filter({ has: page.getByRole('button', { name: 'Move sharing to the live server' }) });
      await note.waitFor();
      await bring(note);
      return { selector: '.room-note:has(button:text-is("Move sharing to the live server"))', pad: 90 };
    },
  },
  'inbox-needs-you': {
    alt: 'The Inbox, with what only you can do and the tasks that need you',
    query: 'hands&needs=2',
    steps: [
      { text: 'Only you can do: the steps no agent can take for you. Mark each one handled.', at: 'section[aria-label="Only you can do"] button:text-is("Mark handled")' },
      { text: 'Tasks that need you, in all your projects. Click one to open it beside the Inbox.', at: 'section[aria-label="Tasks that need you"] .inbox-item' },
    ],
    run: async ({ page }) => {
      await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
      await page.locator('section[aria-label="Only you can do"] [data-hands-id]').first().waitFor();
      await page.locator('section[aria-label="Tasks that need you"] .inbox-item').first().waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'epic-discussion': {
    alt: 'An epic’s panel, with its chat and the message box under it',
    steps: [
      { text: 'Every chat message about the epic, with its replies and the tasks filed from it.', at: '.drawer .epic-discussion .discussion-line .who' },
      { text: 'Write or talk here to post in the project chat about this epic.', at: '.drawer .task-compose .vc-text' },
    ],
    run: async ({ page }) => {
      await view(page, 'board');
      await page.locator('main.board .lane .card.epic-card').first().click();
      await page.locator('.drawer .task-compose .vc-text').waitFor();
      await settled(page, '.drawer .task-compose');
      return { selector: '.drawer .task-compose', pad: 120 };
    },
  },
  'board-kinds': {
    alt: 'The Board’s Show filter, with each epic as a stack of cards in its lane among the tasks',
    steps: [
      { text: 'Show epics, tasks or both.', at: 'main.board button[name="filter-show"]' },
      { text: 'Each epic sits in its lane as a stack of cards, with a bar for each of its tasks.', at: 'main.board .lane .card.epic-card' },
    ],
    run: async ({ page }) => {
      await view(page, 'board');
      await page.locator('main.board .lane .card.epic-card').first().waitFor();
      await page.locator('main.board button[name="filter-show"]').waitFor();
      return { selector: 'main.board', pad: 0 };
    },
  },
  'audit-fields': {
    alt: 'A task’s audit log, with a priority change and who made it',
    steps: [
      { text: 'A task’s audit log lists each change to its status, priority or assignee.', at: '.drawer details.task-audit .audit-list li .text' },
      { text: 'Each one says who made it and when.', at: '.drawer details.task-audit .audit-list li .who' },
    ],
    run: async ({ page }) => {
      await view(page, 'board');
      await page.locator('main.board .lane .card:not(.epic-card)').first().click();
      const drawer = page.locator('.drawer');
      await drawer.getByRole('button', { name: /^Priority .*change$/ }).click();
      const menu = page.locator('.prio-menu');
      await menu.locator('button[aria-checked="false"]').first().click();
      await menu.waitFor({ state: 'hidden' });
      const audit = drawer.locator('details.task-audit');
      await audit.locator('summary').click();
      await audit.getByText(/^Priority set to P\d/).waitFor();
      await settled(page, '.drawer details.task-audit');
      return { selector: '.drawer details.task-audit', pad: 24 };
    },
  },
  'agent-requests': {
    alt: 'The Inbox’s Requests to your agents, with Approve and Deny',
    query: 'members=3&held=1&relay=up',
    steps: [
      { text: 'A message from someone you invited waits here, saying who sent it and which agent it’s for.', at: '.inbox-request' },
      { text: 'Approve sends it to that agent. Deny tells them you declined it.', at: '.inbox-request button:text-is("Approve")' },
    ],
    run: async ({ page }) => {
      await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
      const section = page.getByRole('region', { name: 'Requests to your agents' });
      await section.locator('.inbox-request button:text-is("Approve")').first().waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  channels: {
    alt: 'The chat’s Channels panel, adding a channel for one agent and two people',
    query: 'members=3&relay=up',
    steps: [
      { text: 'Choose New channel under the list.', at: '.channels .channel-add' },
      { text: 'Choose which agents can be asked there.', at: '.channels .channel-agent' },
      { text: 'Choose who it’s meant for. Everyone invited can still read it.', at: '.channels .channel-person' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      const panel = page.getByRole('navigation', { name: 'Channels' });
      await panel.locator('.channel-row').first().waitFor();
      await panel.getByRole('button', { name: 'New channel' }).click();
      await panel.getByRole('textbox', { name: 'Channel name' }).fill('launch');
      await panel.locator('.channel-every').uncheck();
      await panel.locator('.channel-agent').first().check();
      await panel.locator('.channel-everyone').uncheck();
      await panel.locator('.channel-person').nth(0).check();
      await panel.locator('.channel-person').nth(1).check();
      return { selector: '.window', pad: 0 };
    },
  },
  'merge-approvals': {
    alt: 'The Inbox’s Merge approvals, with a pull request waiting for a yes',
    query: 'needs=2&merge=49&signedin=1',
    steps: [
      { text: 'The project, repository and pull request, and why it waits.', at: 'section[aria-label="Merge approvals"] .merge-ask' },
      { text: 'Review opens the approval. Nothing is approved from the list.', at: 'section[aria-label="Merge approvals"] .merge-ask-actions button' },
    ],
    run: async ({ page }) => {
      await page.evaluate(async () => {
        const app = await import('/src/app.ts');
        await app.call('bead_write', { id: app.state.selected, bead: 'yoke-m1', write: { kind: 'comment', text: 'Unblock:\nThe blocker: Merging the voice composer is rated medium risk, at your approval threshold.\nProposed fix: Merge PR #49 once CI is green; a revert undoes it.\nWhat you can do: Approve merging PR #49.' } });
      });
      await page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
      await page.locator('section[aria-label="Merge approvals"] .merge-ask').first().waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'inbox-search': {
    alt: 'The Inbox searched for one word, with its priority and project filters',
    query: 'hands&needs=2',
    steps: [
      { text: 'Search the Inbox. Only items with every word you type stay.', at: '.inbox input[aria-label="Search the Inbox"]' },
      { text: 'Filter by priority or project.', at: '.inbox-filter-project' },
    ],
    run: async ({ page }) => {
      await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
      await page.locator('section[aria-label="Only you can do"] [data-hands-id]').first().waitFor({ state: 'attached' });
      await page.getByRole('searchbox', { name: 'Search the Inbox' }).fill('signing');
      await page.locator('.inbox-search-note').waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'agent-autonomy': {
    alt: 'An agent’s Autonomy, with its level and what happens to other people’s requests',
    steps: [
      { text: 'What happens now to other people’s requests to this agent.', at: '.dialog .autonomy-form .help' },
      { text: 'Slide to its level. YOLO needs your tick.', at: '.dialog .autonomy-form input[name="level"]' },
      { text: 'You answer for what it runs, and can turn YOLO off at any time.', at: '.dialog .autonomy-form .yolo-note' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      const more = page.locator('button[aria-label="More for app"]').first();
      await page.locator('li.agent', { has: more }).first().hover();
      await more.click();
      await page.locator('[role="menu"]').getByText('Autonomy', { exact: true }).click();
      await page.locator('.dialog .autonomy-form input[name="level"]:enabled').fill('4');
      return { selector: '.dialog:has(.autonomy-form)', pad: 24 };
    },
  },
  'project-audit': {
    alt: 'A project’s audit log, newest first, with requests approved, denied and waiting',
    steps: [
      { text: 'What happened, newest first.', at: '.dialog .audit-log .audit-row .audit-action' },
      { text: 'Who did it, whose agent it was, and who answers for it.', at: '.dialog .audit-log .audit-row .audit-who' },
      { text: 'Whether it was approved, and by whom.', at: '.dialog .audit-log .audit-row .audit-terms' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      const facts = page.locator('details.project-facts');
      await facts.waitFor();
      if (!(await facts.evaluate((d) => d.open))) await facts.locator('summary').click();
      await facts.getByRole('button', { name: 'Open the audit log' }).click();
      await page.locator('.dialog .audit-log .audit-row').first().waitFor();
      return { selector: '.dialog:has(.audit-log)', pad: 24 };
    },
  },
  leads: {
    alt: 'The Agents panel in Leads, with agents grouped by job',
    query: 'leads',
    steps: [
      { text: 'Leads groups agents by job. All agents goes back to the full list.', at: '.agents-view' },
      { text: 'Each job’s lead, its workers and whether its rules hold.', at: '.job-name' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      await page.locator('.agents-view').waitFor();
      await page.locator('.job-name').first().waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'project-menu': {
    alt: 'The sidebar’s project menu, open, with Add project at the top and every project',
    steps: [
      { text: 'Click the project’s name to switch to another.', at: 'nav.side button.project-switch' },
      { text: 'Add a project here.', at: 'nav.side .project-menu .add-proj' },
      { text: 'Search is up here now, or press ⌘K.', at: 'nav.side button[aria-label="Search"]' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      await page.locator('nav.side button.project-switch').click();
      await page.locator('nav.side .project-menu .add-proj').waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'guest-channels': {
    alt: 'An invited person’s Channels panel, open on a private channel they are in',
    query: 'mode=guest&demochannels',
    steps: [
      { text: 'Only the channels this person can read are listed.', at: '.channels [data-channel="c-launch"]' },
      { text: 'The open channel shows only its own messages.', at: '.thread .msg' },
    ],
    run: async ({ page }) => {
      const panel = page.getByRole('navigation', { name: 'Channels' });
      await panel.locator('[data-channel="c-design"]').click();
      await page.locator('.thread').getByText('settle the icon').waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'private-channels': {
    alt: 'Adding a private channel for two people, with one marked as needing the newest Yoke',
    query: 'members=3&relay=up&oldyoke',
    steps: [
      { text: 'Only you and the people chosen can read what’s said here.', at: '.channels .channel-note' },
      { text: 'Choose who can read it.', at: '.channels .channel-person' },
      { text: 'Someone whose Yoke can’t read it yet is marked.', at: '.channels .channel-pick .channel-old' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      const panel = page.getByRole('navigation', { name: 'Channels' });
      await panel.locator('.channel-row').first().waitFor();
      await panel.getByRole('button', { name: 'New channel' }).click();
      await panel.getByRole('textbox', { name: 'Channel name' }).fill('budget');
      await panel.locator('.channel-everyone').uncheck();
      await panel.locator('.channel-pick .channel-old').first().waitFor();
      await panel.locator('.channel-person').nth(0).check();
      await panel.locator('.channel-person').nth(1).check();
      return { selector: '.window', pad: 0 };
    },
  },
  'channel-agents': {
    alt: 'Changing which agents a channel holds, in the settings its gear opens',
    steps: [
      { text: 'The gear in a channel’s row opens its settings.', at: '.channels .channel-settings' },
      { text: 'Tick the agents this channel holds, then Save.', at: '.channel-settings-panel .channel-agent' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      const panel = page.getByRole('navigation', { name: 'Channels' });
      await panel.locator('.channel-row').first().waitFor();
      await panel.getByRole('button', { name: 'New channel' }).click();
      await panel.getByRole('textbox', { name: 'Channel name' }).fill('launch');
      await panel.locator('.channel-every').uncheck();
      await panel.locator('.channel-agent[value="app"]').check();
      await panel.getByRole('button', { name: 'Add', exact: true }).click();
      await page.getByRole('heading', { name: 'Agents in #launch' }).waitFor();
      await panel.getByRole('button', { name: 'launch settings' }).click();
      await page.locator('.channel-settings-panel .channel-agent[value="reviewer"]').check();
      return { selector: '.window', pad: 0 };
    },
  },
  'mention-menu': {
    alt: 'The message box’s @ menu, with people, agents, chats and tasks in groups',
    query: 'members=3&photos&calm&relay=up&library=demo',
    steps: [
      { text: 'Type @, and what you can name is grouped by what it is.', at: '.mentions .mention-group-title' },
      { text: 'Each row says what it is. Pick one, or keep typing to narrow the list.', at: '.mentions .mention-row' },
    ],
    run: async ({ page }) => {
      const text = page.locator('.vc-box .vc-text');
      await text.waitFor();
      await page.waitForTimeout(1500);
      await text.click();
      await text.pressSequentially('@');
      await page.locator('.mentions .mention-group-title').nth(3).waitFor();
      return { selector: '.mentions', pad: 24 };
    },
  },
  'board-facets': {
    alt: 'The Board filtered to high-risk tasks, with the choice shown as a purple pill on its filter button',
    steps: [
      { text: 'Filter by size, priority or risk.', at: '.board-filters button[name="filter-size"]' },
      { text: 'Each choice shows on its button. Press × to drop it.', at: '.filter-menu-wrap[data-filter="risk"]' },
    ],
    run: async ({ page }) => {
      await view(page, 'board');
      await page.locator('.board-filters button[name="filter-risk"]').click();
      await page.locator('.board-filter-menu .filter-item[data-value="high"]').click();
      await page.locator('.filter-menu-wrap[data-filter="risk"] .facet-clear').waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'local-web': {
    alt: 'Project details, with Local web’s Open Yoke and Open Plow',
    steps: [
      { text: 'Open this Mac’s projects in your browser.', at: '.project-facts button.local-web-yoke' },
      { text: 'Copy the project’s ID for an agent.', at: '.project-facts button.copy[aria-label="Copy the project ID"]' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      const details = page.locator('details.project-facts');
      if (!(await details.evaluate((d) => d.open))) await details.locator('summary').click();
      await details.locator('button.local-web-yoke').waitFor();
      return { selector: 'details.project-facts', pad: 24 };
    },
  },
  'autonomy-from-settings': {
    alt: 'An agent’s Autonomy, following Settings at YOLO',
    steps: [
      { text: 'An agent with no level of its own follows Settings → Autonomy.', at: '.dialog .autonomy-form label.follow-settings' },
      { text: 'At YOLO, other people’s requests go straight to it.', at: '.dialog .autonomy-form .help' },
    ],
    run: async ({ page }) => {
      await page.evaluate(() => localStorage.setItem('yoke-mock-risk-levels', JSON.stringify({ ask_before_merging_at: 'very-high', autonomy: 'yolo', low: 'a', medium: 'b', high: 'c', very_high: 'd' })));
      // The rows show the level from each project's last read, and the next one can be 15 s away.
      // Every project, not the selected one: the first `app` row is another Mac's.
      await page.evaluate(async () => {
        const { refreshProject, state } = await import('/src/app.ts');
        await Promise.all(state.projects.map((p) => refreshProject(p.id)));
      });
      await view(page, 'chat');
      const more = page.locator('button[aria-label="More for app"]').first();
      await page.locator('li.agent', { has: more }).first().hover();
      await more.click();
      await page.locator('[role="menu"]').getByText('Autonomy', { exact: true }).click();
      await page.locator('.dialog .autonomy-form label.follow-settings', { hasText: 'Follow Settings (YOLO)' }).waitFor();
      return { selector: '.dialog:has(.autonomy-form)', pad: 24 };
    },
  },
  'person-panel': {
    alt: 'A person’s side panel beside the chat: what waits on them, their messages and Library items',
    query: 'signedin=1&silent=1&update=none&relay=up&people&dms&personpanel&library=demo',
    steps: [
      { text: 'Press a person’s name in the chat to open their panel.', at: 'aside.person-panel' },
      { text: 'What waits on their answer comes first.', at: 'aside.person-panel details.person-needs summary' },
      { text: 'Write to them with Message.', at: 'aside.person-panel .person-message' },
    ],
    run: async ({ page }) => {
      await page.locator('.person-pill', { hasText: 'Priya Nair' }).first().click();
      const panel = page.locator('aside.person-panel');
      await panel.locator('.person-library .lib-tile').first().waitFor({ timeout: 15_000 });
      return { selector: '.window', pad: 0 };
    },
  },
  'new-messages': {
    alt: 'The chat scrolled up, with a New messages pill above the message box',
    steps: [
      { text: 'Scrolled up, the chat stays where you put it.', at: 'main.chat .thread' },
      { text: 'New messages wait below. Press the pill to go to the end.', at: '.chat-new-messages' },
    ],
    run: async ({ page }) => {
      // A long thread, read from the mock's storage, with a question still waiting so the chat polls.
      // Each post asks something, since plain news folds under one line.
      await page.evaluate(() => {
        const id = '01SEEDLOCAL';
        const events = Array.from({ length: 40 }, (_, i) => [
          { type: 'posted', id: `rq${i}`, at: 1_001 + i * 10, file: `rq${i}.md`, text: `Step ${i + 1} is done. Shall I start the next one?\n\nI checked it against the plan and left a note on the task.` },
        ]).flat();
        events.push({ type: 'sent', id: 'rwait', at: Date.now(), to: id, label: 'Concierge', text: 'Is the new build up?' });
        localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events));
      });
      // The chat loads a thread once: forget it, and it is read again from storage.
      await page.evaluate(async () => {
        const [{ state, select }, { chat, loadThreads }] = await Promise.all([import('/src/app.ts'), import('/src/chat.ts')]);
        select('01SEEDLOCAL');
        chat.threads.delete('01SEEDLOCAL');
        await loadThreads(state.projects);
      });
      await view(page, 'chat');
      await page.locator('.thread [data-msg="rq20#0"]').waitFor({ state: 'attached' });
      await page.waitForTimeout(1000);
      await page.evaluate(() => { const t = document.querySelector('main.chat .thread'); t.scrollTop = Math.max(0, t.scrollHeight - t.clientHeight - 1500); });
      await page.waitForTimeout(500);
      await page.evaluate(async () => {
        const { call } = await import('/src/app.ts');
        await call('chat_record', { id: '01SEEDLOCAL', event: { type: 'posted', id: 'rnew', at: Date.now(), file: 'rnew.md', text: 'Yes: the new build is up.' } });
      });
      await page.locator('.chat-new-messages').waitFor({ timeout: 10_000 });
      return { selector: '.chat-new-messages', pad: 220 };
    },
  },
  'chat-voices': {
    alt: 'The main chat with other people’s words larger, a line where the next conversation starts, and a thread with a gray routine answer above one that needs you, in the normal colour',
    query: 'agentnames&members=3',
    steps: [
      { text: 'What other people write is a size larger.', at: '.thread-list .msg.them .bubble p' },
      { text: 'A line marks where another person starts the next conversation.', at: '.thread [data-msg="voices3"] .who' },
      { text: 'An agent’s routine answer is gray.', at: '.thread-list .msg.under-ask:not(.needs-person) > .reply-body p' },
      { text: 'One marked as needing you keeps its normal colour.', at: '.thread-list .msg.needs-person > .reply-body p' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      // Only these conversations, read from the mock's storage.
      await page.evaluate(async () => {
        const id = '01SEEDLOCAL', now = Date.now();
        const priya = { id: 'm1', name: 'Priya Nair', role: 'guest' }, sam = { id: 'm0', name: 'Sam Ortiz', role: 'guest' };
        const sent = (msg, m, text, author) => ({ type: 'sent', id: msg, at: now - m * 60_000, to: id, label: 'Concierge', text, ...(author ? { author } : {}) });
        const answer = (msg, m, n, text, from) => ({ type: 'reply', id: msg, at: now - m * 60_000, file: `${msg}-${n}.md`, seq: null, is_final: true, text, from });
        localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify([
          sent('voices1', 41, 'Can we give people a little longer to pause while they dictate?', priya),
          answer('voices1', 38, 1, 'Yes. The countdown now waits two seconds before it sends.', 'Atlas'),
          sent('voices2', 27, 'Does Stop still end the recording right away?'),
          answer('voices2', 24, 1, 'Yes. The button and the shortcut both stop it at once.', 'Cedar'),
          sent('voices3', 12, 'I tried the new build on my laptop. Two seconds feels right.', sam),
          answer('voices3', 10, 1, 'The headset kept recording through a two-second pause, and the tests pass.', 'Atlas'),
          answer('voices3', 6, 2, 'Shall I merge it before the demo?\n\n<!-- yoke:needs-answer -->', 'Atlas'),
        ]));
        const [{ state, select, render }, { chat, loadThreads }] = await Promise.all([import('/src/app.ts'), import('/src/chat.ts')]);
        select(id);
        chat.threads.delete(id);
        await loadThreads(state.projects);
        chat.threads.set(id, chat.threads.get(id).filter((e) => e.id.startsWith('voices')));
        render();
      });
      await page.getByRole('button', { name: 'Collapse the sidebar' }).click();
      await page.locator('.thread .thread-bar[data-thread="voices3"]').click();
      // Off the messages, so none shows its hover buttons.
      await page.mouse.move(0, 0);
      await page.locator('.thread-list .msg.needs-person').waitFor();
      await settled(page, '.thread-list .msg.needs-person');
      return { selector: '.window', pad: 0 };
    },
  },
  'settled-ask': {
    alt: 'An agent’s question in the chat marked Settled in, with a pill to the message that settled it',
    query: 'settled',
    steps: [
      { text: 'A question its agent settled says so under it.', at: '.working.note.settled' },
      { text: 'Press the pill to read the message that settled it.', at: '.working.note.settled .msg-pill' },
    ],
    run: async ({ page }) => {
      // A settled question folds away with the news around it: open its line.
      await page.locator('.working.note.settled').waitFor({ state: 'attached' });
      await page.locator('.chat-fold:has(.working.note.settled) > summary').click();
      await settled(page, '.working.note.settled');
      return { selector: '.working.note.settled', pad: 220 };
    },
  },
  'arci-rows': {
    alt: 'A task’s panel with Accountable, Responsible, Consult and Inform rows under its description',
    query: 'hooli=1&signedin=1&silent=1&update=none&relay=up',
    steps: [
      { text: 'Who is Accountable, Responsible, Consulted and Informed: four rows under the description.', at: '.drawer .arci-rows > .arci-row' },
      { text: 'Add more people to Consult and Inform.', at: '.drawer .arci-row-c' },
    ],
    run: async ({ page }) => {
      await view(page, 'board');
      await page.locator('main.board .card:not(.epic-card)').first().click();
      await page.locator('.drawer .task-assignee').waitFor();
      await settled(page, '.drawer .arci-rows');
      return { selector: '.drawer .arci-rows', pad: 90 };
    },
  },
  'reply-mentions': {
    alt: 'An agent’s reply that @mentions two people and an agent, each drawn as a pill',
    query: 'members=3&photos&calm&silent&relay=up&replymentions',
    steps: [
      { text: 'People an agent @mentions show as pills with their faces.', at: '.reply-body:has-text("screenshots") .person-mention' },
      { text: 'So do the agents it names.', at: '.reply-body:has-text("screenshots") .agent-pill' },
    ],
    run: async ({ page }) => {
      await page.locator('.thread-bar[data-thread="01REPLYMENTIONS"]').click();
      const reply = page.locator('.reply-body', { hasText: 'screenshots' });
      await reply.locator('.person-mention').first().waitFor();
      await settled(page, '.reply-body .person-mention');
      return { selector: '.window', pad: 0 };
    },
  },
  'command-k': {
    alt: 'Command-K with results drawn like the @ menu, including people and chats',
    query: 'signedin=1&silent=1&update=none',
    steps: [
      { text: 'Each result has its icon, its name and a detail line.', at: '.command-results .command-option' },
      { text: 'The open project’s people and chats are among the results.', at: '.command-results h2:text-is("People")' },
    ],
    run: async ({ page }) => {
      await view(page, 'chat');
      await page.keyboard.press('Meta+k');
      await page.locator('.command-palette [role="combobox"]').fill('a');
      await page.locator('.command-results h2', { hasText: 'People' }).waitFor();
      return { selector: '.command-palette', pad: 24 };
    },
  },
  'node-agents': {
    alt: 'The Agents panel with a Claude agent running on this Mac’s Yoke node',
    steps: [
      { text: 'Agents started on this Mac’s node are listed here, with their state.', at: '.node-agents .node-agent' },
      { text: 'Each running one has its own Stop.', at: '.node-agents .node-agent-row-stop' },
    ],
    run: async ({ page }) => {
      await page.locator('.panel-add-agent').click();
      const dialog = page.getByRole('dialog', { name: 'Add agents' });
      await dialog.locator('.where-here').click();
      await dialog.locator('.type-tile', { hasText: 'Claude' }).first().click();
      await dialog.locator('.hire-node input').check();
      await dialog.getByRole('button', { name: 'Add', exact: true }).click();
      await dialog.locator('.hire-status', { hasText: "on this Mac's node" }).waitFor();
      await page.keyboard.press('Escape');
      await page.locator('.node-agents .node-agent', { hasText: 'Running' }).waitFor();
      await settled(page, '.node-agents');
      return { selector: '.node-agents', pad: 120 };
    },
  },
  'agent-counts': {
    alt: 'The Agents panel, with each Mac’s and each person’s agents counted as working and idle',
    query: 'macs&signedin&firstsignin&ownphoto',
    steps: [
      { text: 'Each Mac’s row counts its agents: working in green, idle in gray.', at: 'aside.panel .mac-head .agent-counts' },
      { text: 'A person’s row adds up all their Macs.', at: 'aside.panel .owner-head .agent-counts' },
    ],
    run: async ({ page }) => {
      const prompt = page.locator('.update-prompt');
      if (await prompt.count()) await prompt.locator('button').first().click();
      await page.locator('aside.panel .remote-cook[data-cook="sun-1"]').waitFor({ timeout: 15_000 });
      await page.locator('aside.panel .mac-head .agent-counts').first().waitFor();
      await settled(page, 'aside.panel .owner-head .agent-counts');
      return { selector: 'aside.panel', pad: 0 };
    },
  },
  'move-paused': {
    alt: 'Settings → Usage limits, with Also move agents already paused on a limit unticked',
    query: 'accounts&limitpause',
    steps: [
      { text: 'After you upgrade this is off: agents paused on a limit stay where they are.', at: 'section:has(> h2:text-is("Usage limits")) input[name="move_paused"]' },
      { text: 'Tick it to move them to another account again.', at: 'section:has(> h2:text-is("Usage limits")) label:has(input[name="move_paused"])' },
    ],
    run: async ({ page }) => {
      const section = await settings(page, 'Usage limits');
      await section.locator('input[name="move_paused"]').waitFor();
      return { selector: 'section:has(> h2:text-is("Usage limits"))', pad: 24 };
    },
  },
  'one-year-token': {
    alt: 'A Claude account’s card in Settings → Accounts, with Use a one-year token',
    query: 'accounts&folder',
    steps: [
      { text: 'Press Use a one-year token to run this account’s agents on a token.', at: '.settings .account[data-id="01jteam"] button.use-token' },
      { text: 'Sign in as the account’s own email: another one is refused.', at: '.settings .account[data-id="01jteam"]' },
    ],
    run: async ({ page }) => {
      await settings(page, 'Accounts');
      await page.locator('.settings .account[data-id="01jteam"] button.use-token').waitFor();
      await settled(page, '.settings .account[data-id="01jteam"]');
      return { selector: '.settings .account[data-id="01jteam"]', pad: 24 };
    },
  },
  'keep-improving': {
    alt: 'Settings opening on Keep improving, above Autonomy',
    query: 'silent=1&update=none',
    steps: [
      { text: 'Keep improving is now the first section of Settings.', at: '.keep-improving-settings h2' },
      { text: 'A project you add with Beads tasks starts with it on.', at: '.keep-improving-settings label' },
    ],
    run: async ({ page }) => {
      await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'settings' }));
      await page.locator('.keep-improving-settings label', { hasText: 'Keep improving this project' }).waitFor();
      return { selector: '.keep-improving-settings', pad: 24 };
    },
  },
  'choose-option': {
    alt: 'A picture offered as Option B in a thread, chosen with its check mark',
    query: 'media&calm&silent=1&update=none',
    steps: [
      { text: 'Point at the option you want and press the check mark. Your latest choice stays marked.', at: '.thread-panel .message-media:has(img[alt="Option B"]) [aria-label="Choose option B"]' },
      { text: 'Or press Sketch to draw on it. Your reply names that option too.', at: '.thread-panel .message-media:has(img[alt="Option B"]) [aria-label="Sketch"]' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      await page.locator('main.chat .thread-bar').last().click();
      const panel = page.locator('.thread-panel');
      const b = panel.locator('.message-media', { has: page.locator('img[alt="Option B"]') }).first();
      // Option B came in a progress update, which stays in view once the answer is in, since it holds an option.
      await b.waitFor();
      await b.scrollIntoViewIfNeeded();
      await b.hover();
      await b.getByRole('button', { name: 'Choose option B' }).click();
      await panel.locator('.msg.me', { hasText: 'Option B' }).last().waitFor();
      await panel.locator('[aria-label="Choose option B"][aria-pressed="true"]').first().waitFor();
      await b.scrollIntoViewIfNeeded();
      await b.hover();
      return { selector: '.window', pad: 0 };
    },
  },
  'keep-your-place': {
    alt: 'The Board after coming back to it, with the same card open and an unsent message in its box',
    query: 'calm&signedin=1&silent=1&update=none',
    steps: [
      { text: 'Come back to the Board, and the card you had open is open.', at: '.drawer .task-title' },
      { text: 'The message you hadn’t sent is still in its box.', at: '.drawer .task-compose .vc-text' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'board');
      await page.locator('main.board .card:not(.epic-card)').first().click();
      const words = page.locator('.drawer .task-compose .vc-text');
      await words.fill('Before you merge this, can you check it on a small screen?');
      await view(page, 'chat');
      await page.locator('.vc-box .vc-text').waitFor();
      await view(page, 'board');
      await words.waitFor();
      await settled(page, '.drawer .task-compose');
      if (!(await words.evaluate((box) => box.value)).startsWith('Before you merge')) throw Error('The unsent message is gone');
      return { selector: '.window', pad: 0 };
    },
  },
  'epic-deploy': {
    alt: 'An epic’s Deploy section, with the project’s previews to choose from and a deploy button',
    query: 'site=several&epics=1&signedin=1&silent=1&update=none',
    steps: [
      { text: 'Choose which preview this epic goes to.', at: '.drawer .epic-deploy-section select.epic-deploy-target' },
      { text: 'Read who can open it and what it costs, then deploy.', at: '.drawer .epic-deploy-section button.epic-deploy' },
    ],
    run: async ({ page }) => {
      await view(page, 'board');
      await page.locator('main.board .lane .card.epic-card').first().click();
      const section = page.locator('.drawer .epic-deploy-section');
      await section.locator('button.epic-deploy:not([disabled])').waitFor();
      await settled(page, '.drawer .epic-deploy-section');
      return { selector: '.drawer .epic-deploy-section', pad: 24 };
    },
  },
  'paired-macs': {
    alt: 'The Macs paired with your account, in Settings, with this Mac first and two others',
    query: 'signedin=1&nodemacs=paired&silent=1&update=none',
    steps: [
      { text: 'Each Mac shows whether it’s online, or when it was last seen.', at: '.your-macs-section .your-macs li:nth-child(3) .your-macs-status' },
      { text: 'Unpair the Mac you’re using here.', at: '.your-macs-section .your-macs-unpair' },
    ],
    run: async ({ page }) => {
      await settings(page, 'Macs');
      const paired = page.locator('.your-macs-section');
      await paired.locator('.your-macs li').nth(2).waitFor();
      await paired.evaluate((el) => el.scrollIntoView({ block: 'center' }));
      return { selector: '.your-macs-section', pad: 24 };
    },
  },
  'several-shared-projects': {
    alt: 'The project list with two projects shared by other people, the second just joined',
    query: 'joined=1&invite=2&signedin=1&silent=1&relay=up&update=none',
    steps: [
      { text: 'Each project you joined is in your list, with who shared it.', at: 'nav.side .projects > li:has-text("Lantern")' },
      { text: 'Leave one here. The others stay.', at: 'main button:has-text("Leave project…")' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      // One invited person, Sam, in projects Marlow owns. The mock signs in as Ana Lee and has her
      // answer for a joined project, which would show two names for each of them.
      await page.evaluate(async () => {
        (await import('/src/signin.ts')).signedInPerson().name = 'Sam';
        const ipc = window.__TAURI_INTERNALS__, mock = ipc.invoke.bind(ipc);
        ipc.invoke = async (cmd, ...rest) => {
          const answer = await mock(cmd, ...rest);
          return cmd === 'room_accountable' ? JSON.parse(JSON.stringify(answer).replaceAll('Ana Lee', 'Marlow')) : answer;
        };
        (await import('/src/app.ts')).render();
      });
      await page.locator('main textarea[name=link]').waitFor();
      await page.locator('main').getByRole('button', { name: 'Join', exact: true }).click();
      await page.locator('.app-bar h1', { hasText: 'Lantern' }).waitFor();
      await page.getByRole('button', { name: 'Leave project…' }).waitFor();
      await page.locator('nav.side .project-switch').click();
      await page.locator('nav.side .projects > li').filter({ hasText: 'Shared by' }).nth(1).waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'yoke-team-mention': {
    alt: 'The @ list with a person marked Yoke support, beside a conversation with that person',
    query: 'signedin=1&supportdm&calm',
    steps: [
      { text: 'Type @ and a name. People on the Yoke team are marked Yoke support.', at: '.mentions .mention-row:has-text("Ada Park")' },
      { text: 'Pick one and write here. It goes to that person, not into the project’s chat.', at: '.support-dm-panel textarea.support-dm-box' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      const text = page.locator('.composer-wrap .vc-text');
      const member = page.locator('.mentions .mention-row').filter({ hasText: 'Ada Park' }).first();
      await text.click();
      await text.pressSequentially('@ada');
      await member.click();
      await page.getByRole('complementary', { name: 'Conversation with Ada Park' }).waitFor();
      await page.locator('.support-dm-panel textarea.support-dm-box').waitFor();
      // The list again, so the picture shows it beside the conversation it opens.
      await text.click();
      await text.pressSequentially('@ada');
      await member.waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'dark-theme': {
    alt: 'Settings in the dark theme, at Appearance, with System, Light and Dark',
    steps: [
      { text: 'Pick Dark or Light here.', at: '.theme-choices button:nth-of-type(3)' },
      { text: 'System follows your Mac, and changes when it does.', at: '.theme-choices button:nth-of-type(1)' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      // From the account menu, not setMode: pictures saved earlier in a bundled run make Vite reload
      // the app's modules, and an import here can then be a second copy that isn't on screen.
      await page.locator('.account [aria-haspopup="menu"]').click();
      await page.getByRole('menuitem', { name: /^Settings/ }).first().click();
      const themes = page.getByRole('radiogroup', { name: 'Theme' });
      await themes.waitFor();
      await themes.getByRole('radio', { name: 'Dark', exact: true }).click();
      await page.locator('html[data-theme="dark"]').waitFor({ state: 'attached' });
      await themes.evaluate((el) => el.scrollIntoView({ block: 'center' }));
      return { selector: '.window', pad: 0 };
    },
  },
  'threads-list': {
    alt: 'The Threads list, with threads from General and #launch, the newest reply first',
    query: 'demochannels&calm&relay=up&members=3',
    steps: [
      { text: 'Threads sits above your channels.', at: '.threads-row' },
      { text: 'Each row shows its channel, the first message and the newest reply. Click one to open it.', at: '.threads-list .threads-item' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      // A thread in General and a reply in the launch channel, so the list has more than one channel's.
      await page.evaluate(async () => {
        const { call, state } = await import('/src/app.ts');
        const record = (event) => call('chat_record', { id: state.selected, event });
        const reply = (id, minutes, text) => {
          const at = Date.now() - minutes * 60_000;
          return record({ type: 'reply', id, at, file: `${id}-${at}.md`, seq: null, is_final: true, text });
        };
        await record({ type: 'sent', id: '01MSGPRICING', at: Date.now() - 40 * 60_000, to: state.selected, label: 'AD', text: 'Can we ship the new pricing page this week?' });
        await reply('01MSGPRICING', 35, 'Yes, two things are left.');
        await reply('01MSGLAUNCH1', 10, 'The announcement is drafted.');
      });
      await page.locator('.threads-row').click();
      await page.locator('.threads-picks').getByRole('button', { name: 'All', exact: true }).click();
      await page.locator('.threads-item[data-thread="01MSGLAUNCH1"]').waitFor();
      await page.locator('.threads-item[data-thread="01MSGPRICING"]').waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'threads-choices': {
    alt: 'The Threads list with Unread and Mentions first picked: a thread that mentions you on top, and one marked Needs you',
    query: 'demochannels&calm&people=1',
    steps: [
      { text: 'Show only the threads with something new, or all of them.', at: '.threads-picks [aria-label="Which threads"] button' },
      { text: 'Put the ones that mention you on top.', at: '.threads-picks [aria-label="Order"] button:last-child' },
      { text: 'Someone is waiting for you here. Once read, it moves to All, and a red line here says it still needs you.', at: '.threads-list .threads-needs-you' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      await page.evaluate(async () => {
        const [{ call, state }, { resetThreads }] = await Promise.all([import('/src/app.ts'), import('/src/threadOpen.ts')]);
        // What came before the list was first shown counts as read, so that is put before these replies.
        localStorage.setItem(`yoke.threads-read.${state.selected}`, JSON.stringify({ since: Date.now() - 25 * 60_000, at: {} }));
        resetThreads();
        const record = (event) => call('chat_record', { id: state.selected, event });
        const threads = [
          ['01MSGMENTION', 50, 'Who can look at the welcome page before Friday?', 12, '@Ana Lee the new welcome page is ready for you to read.'],
          ['01MSGNEEDS', 40, 'Can we ship the new pricing page this week?', 20, '<!-- yoke:needs-answer -->\nTwo things are left. Shall I ship it without the yearly plan?'],
          ['01MSGNEW', 30, 'How is the announcement going?', 6, 'The announcement is drafted.'],
        ];
        new MutationObserver(() => { window.__noticed ||= !!document.querySelector('.toast')?.textContent.includes('mentioned you'); }).observe(document.body, { childList: true });
        // Every question first: one written after a reply that needs an answer counts as the answer.
        for (const [id, minutes, text] of threads) await record({ type: 'sent', id, at: Date.now() - minutes * 60_000, to: state.selected, label: 'AD', text });
        for (const [id, , , minutes, text] of threads.sort((a, b) => b[3] - a[3])) {
          const at = Date.now() - minutes * 60_000;
          await record({ type: 'reply', id, at, file: `${id}-${at}.md`, seq: null, is_final: true, text });
        }
      });
      await page.locator('.threads-row').click();
      await page.locator('.threads-picks').getByRole('button', { name: 'Mentions first', exact: true }).click();
      await page.locator('.threads-item[data-thread="01MSGMENTION"]').waitFor();
      await page.locator('.threads-item[data-thread="01MSGNEEDS"] .threads-needs-you').waitFor();
      // The mention's own notice covers the top of the list for a few seconds.
      await page.waitForFunction(() => window.__noticed && !document.querySelector('.toast'), null, { timeout: 30_000 });
      return { selector: '.window', pad: 0 };
    },
  },
  'emoji-picker': {
    alt: 'The emoji picker open over the message box',
    query: 'calm',
    steps: [
      { text: 'Press the smiley to pick an emoji.', at: '.vc-box button[aria-label="Emoji"]' },
      { text: 'Search by name. In the message box, a colon and a name does the same.', at: '.emoji-picker input' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      const text = page.locator('.vc-box .vc-text');
      await text.waitFor();
      await page.waitForTimeout(1500);
      await text.fill('The new search page is live ');
      await page.getByRole('button', { name: 'Emoji', exact: true }).click();
      await page.locator('.emoji-picker input').waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'camera-bubble': {
    alt: 'A screen video recording part of the chat, with a round camera bubble in its corner',
    steps: [
      { text: 'Your camera shows in a round bubble in the video.', at: '.camera-bubble' },
      { text: 'Turn Camera off or on while you record.', at: '.screen-video-bar .camera-toggle' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      // A drawn face stands in for the camera, which a headless browser doesn't have.
      await page.evaluate(() => {
        const canvas = Object.assign(document.createElement('canvas'), { width: 640, height: 640 }), c = canvas.getContext('2d');
        const disc = (color, x, y, rx, ry) => { c.fillStyle = color; c.beginPath(); c.ellipse(x, y, rx, ry, 0, 0, 7); c.fill(); };
        const draw = () => {
          c.fillStyle = '#cfd8d3';
          c.fillRect(0, 0, 640, 640);
          disc('#3f6b5c', 320, 660, 230, 220);
          disc('#e2b48f', 320, 300, 125, 150);
          disc('#4a342a', 320, 200, 135, 85);
          disc('#2c2420', 272, 300, 11, 14);
          disc('#2c2420', 368, 300, 11, 14);
          c.strokeStyle = '#2c2420';
          c.lineWidth = 8;
          c.beginPath();
          c.arc(320, 350, 45, 0.3, Math.PI - 0.3);
          c.stroke();
        };
        draw();
        setInterval(draw, 100);
        // On the prototype: WebKit drops one set on navigator.mediaDevices, and the page then asks for the real camera.
        MediaDevices.prototype.getUserMedia = async () => canvas.captureStream(10);
      });
      await page.mouse.move(420, 130);
      await page.mouse.down();
      await page.mouse.move(860, 560, { steps: 6 });
      await page.mouse.up();
      await page.getByRole('dialog', { name: 'Selection' }).getByRole('button', { name: 'Video', exact: true }).click();
      await page.locator('.screen-video-bar').getByRole('button', { name: 'Stop', exact: true }).waitFor();
      await page.waitForFunction(() => document.querySelector('.camera-bubble-video')?.videoWidth > 0);
      return { selector: '.window', pad: 0 };
    },
  },
  'help-sidebar': {
    alt: 'Help at the foot of the sidebar, with its greeting in the chat',
    steps: [
      { text: 'Help is now at the foot of the sidebar.', at: 'nav.side button:has-text("Help")' },
      { text: 'Click it and ask your question in the chat.', at: '.help-offers li:first-child' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await page.locator('nav.side').getByRole('button', { name: 'Help', exact: true }).click();
      await page.locator('.help-offers').last().waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'own-agent-message': {
    alt: 'A message to finch, an agent Sam added from their own Mac, waiting for Sam to approve it',
    query: 'members=3&owneragent&relay=up&calm',
    steps: [
      { text: 'Type @ and the agent’s name. The box says whose agent it goes to.', at: ':text("Goes to finch")' },
      { text: 'Under a message you sent, see whether it waits for approval.', at: ':text("to approve this for finch")' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      await page.locator('.owner-agents-group').waitFor();
      const text = page.locator('.vc-box .vc-text');
      const draft = async (words) => {
        await text.click();
        await page.keyboard.type('@fin');
        await page.locator('.mentions li', { hasText: '@finch' }).waitFor();
        await page.keyboard.press('Enter');
        await page.keyboard.type(words);
        await page.getByText('Goes to finch').waitFor();
      };
      await draft('check the signup page');
      await page.keyboard.press('Enter');
      await page.getByText('to approve this for finch').waitFor();
      await draft('and the pricing page');
      return { selector: '.window', pad: 0 };
    },
  },
  'copy-logs': {
    alt: 'The Copy logs dialog, showing the cleaned log',
    steps: [
      { text: 'Read exactly what gets copied. Private details read [hidden].', at: '.copy-logs-text' },
      { text: 'Copy it, then paste it to your coding agent.', at: '.copy-logs-copy' },
    ],
    run: async ({ page }) => {
      await page.keyboard.press('Meta+k');
      await page.getByRole('combobox', { name: 'Search commands' }).fill('copy logs');
      await page.getByRole('option', { name: /Copy logs/ }).waitFor();
      await page.keyboard.press('Enter');
      await page.locator('.copy-logs-copy:not(:disabled)').waitFor();
      return { selector: '.copy-logs', pad: 24 };
    },
  },
  'agents-panel-layout': {
    alt: 'The Agents panel of a project whose agents aren’t running: the note sits under This Mac, with the other Mac’s agents in their usual place below',
    query: 'restart=off&signedin=1&update=none',
    steps: [
      { text: 'What’s wrong, under the Mac those agents run on.', at: '.agents .mac-note p' },
      { text: 'Your other Macs stay where they always are.', at: '.agents .mac-note ~ .mac-head' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      await page.locator('.agents .mac-note').waitFor();
      await settled(page, '.agents .mac-note');
      return { selector: '.window', pad: 0 };
    },
  },
  'mention-tint': {
    alt: 'Two chat messages that mention you, tinted blue across their width, and one between them that isn’t',
    query: 'silent&signedin=1&update=none&people=1',
    steps: [
      { text: 'This message mentions you, so it’s tinted.', at: '[data-msg="tint-named"] .bubble' },
      { text: 'Your name stands out in it.', at: '[data-msg="tint-named"] .mention.you' },
      { text: '@all reaches you too.', at: '[data-msg="tint-all"] .mention.you' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await chatOf(page, [
        said('tint-named', 7, '@Ana could you read the pricing page before noon?', SAM),
        { type: 'posted', id: 'tint-plain', at: Date.now() - 5 * 60_000, file: 'tint.md', text: 'The pricing page is up, and its links all work.' },
        said('tint-all', 3, '@all lunch is at one.', PRIYA),
      ], 'tint-all');
      await page.locator('[data-msg="tint-all"].names-you').waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'library-labels': {
    alt: 'The Library showing only items labelled Launch, with the list of labels open and labels on each item',
    query: 'library=demo',
    steps: [
      { text: 'Open Labels to find one, or press a label on any item.', at: '.lib-labels-open' },
      { text: 'Choose a label to see only the items that have it.', at: '.lib-label-pick[aria-pressed="true"]' },
      { text: 'This gives an item labels of your own.', at: '.lib-item button[aria-label^="Label "]' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await page.locator('nav.side').getByRole('button', { name: 'Library', exact: true }).click();
      const library = page.locator('main.library');
      await library.locator('.lib-item').first().waitFor();
      await page.getByRole('button', { name: 'Compact', exact: true }).click();
      for (const [title, words] of [['Onboarding screen.png', 'Launch, Design review'], ['Launch checklist', 'Launch']]) {
        await page.getByRole('button', { name: `Label ${title}` }).click();
        await page.keyboard.type(words);
        await page.keyboard.press('Enter');
        await library.locator('.lib-item', { hasText: title }).locator('.lib-label', { hasText: 'Launch' }).waitFor();
      }
      await library.locator('.lib-labels-open').click();
      await library.locator('.lib-label-pick', { hasText: 'Launch' }).click();
      await library.locator('.lib-label-pick[aria-pressed="true"]').waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'short-links': {
    alt: 'A chat where long web addresses show their site and the start of their path',
    query: 'silent&signedin=1&update=none&people=1',
    steps: [
      { text: 'A long address shows its site and the start of its path. Click to open it.', at: '[data-msg="link-first"] a' },
      { text: 'Rest your pointer on one to see the whole address.', at: '[data-msg="link-next"] a' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await chatOf(page, [
        said('link-first', 6, 'The steps are at https://docs.example.com/guides/getting-started/installing-on-a-mac/with-homebrew?from=chat#step-2', SAM),
        said('link-next', 4, 'Thanks. I used https://help.example.com/articles/moving-to-a-new-mac/before-you-start/checklist for the old one.', PRIYA),
      ], 'link-next');
      await page.locator('[data-msg="link-first"] a').waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'sketch-send': {
    alt: 'The sketch canvas over the whole window, with a drawing and the list of people to send it to as a DM',
    query: 'demochannels&calm&silent&signedin=1&update=none&relay=up&members=3',
    steps: [
      { text: 'Send the sketch and its note to the chat.', at: '.inline-sketch button:has-text("Send to chat")' },
      { text: 'Or pick one or more people to send it to as a DM.', at: '.inline-sketch .sketch-dm-people' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      await page.getByRole('button', { name: 'Draw on a canvas', exact: true }).click();
      const sketch = page.locator('.inline-sketch');
      await sketch.locator('.excalidraw').waitFor();
      const box = await sketch.locator('canvas').last().boundingBox();
      const drag = async (tool, from, to) => {
        await sketch.locator(`label:has([data-testid="toolbar-${tool}"])`).click();
        await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 8 });
        await page.mouse.up();
      };
      await drag('rectangle', [0.36, 0.27], [0.64, 0.56]);
      await drag('ellipse', [0.57, 0.32], [0.62, 0.42]);
      await drag('arrow', [0.55, 0.37], [0.41, 0.37]);
      await sketch.getByLabel('Sketch note', { exact: true }).fill('Move the logo to the left');
      await sketch.getByRole('button', { name: 'or Send as a DM', exact: true }).click();
      await sketch.getByLabel('Priya Nair').check();
      await sketch.getByText('Keeping draft on this Mac…').waitFor({ state: 'hidden' });
      return { selector: '.window', pad: 0 };
    },
  },
  'agent-queue': {
    alt: 'The Inbox, where an approved new agent named Finch waits its turn to start',
    query: 'members=1&relay=up&heldhire=busy&silent=1&signedin=1&update=none',
    steps: [
      { text: 'Approved once, this agent starts by itself when it’s its turn.', at: '.inbox-hire-note' },
      { text: 'Changed your mind? Deny it before it starts.', at: '.inbox-request:has(.inbox-hire-note) button:has-text("Deny")' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
      const row = page.locator('.inbox-request', { hasText: 'Finch' });
      await row.getByRole('button', { name: 'Approve', exact: true }).click();
      await row.locator('.inbox-hire-note', { hasText: 'Queued.' }).waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'reply-model': {
    alt: 'A Concierge’s reply in a thread, with the model that wrote it beside its time',
    query: 'models&silent&signedin=1&update=none',
    steps: [
      { text: 'The Concierge’s reply, in the message’s thread.', at: '.thread-panel .msg.spoken:has(.who-model) .reply-body p' },
      { text: 'The model that wrote this reply. Rest your pointer on it for its full name.', at: '.thread-panel .who-model' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      // Without the pointer, whose hover card would cover the reply.
      await page.locator('.thread [data-msg="01MODELOPUS"]').locator('xpath=following::b[.="1 reply"][1]').dispatchEvent('click');
      await page.locator('.thread-panel .who-model').waitFor();
      await settled(page, '.thread-panel .who-model');
      return { selector: '.window', pad: 0 };
    },
  },
  'selection-help': {
    alt: 'A selected part of Yoke, with an Ask Help button among the image’s buttons',
    query: 'silent&signedin=1&update=none',
    steps: [
      { text: 'Drag over any part of Yoke to select it.', at: '[role="dialog"][aria-label="Selection"] img' },
      { text: 'Press Ask Help to ask about it.', at: '[role="dialog"][aria-label="Selection"] button[aria-label="Ask Help"]' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await selectPart(page);
      await page.getByRole('dialog', { name: 'Selection' }).getByRole('button', { name: 'Ask Help', exact: true }).waitFor();
      if (await page.locator('.capture-note').count()) throw Error('The first-pictures note is in the picture');
      return { selector: '.window', pad: 0 };
    },
  },
  'send-key': {
    alt: 'Settings, with ⌘Return picked as the key that sends a message',
    query: 'silent&signedin=1&update=none',
    steps: [
      { text: 'Pick this, and Return only adds a line.', at: '#settings-sending-messages label:has-text("⌘Return sends")' },
      { text: 'Or keep Return as the key that sends.', at: '#settings-sending-messages label:has-text("Return sends")' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'settings' }));
      const section = page.locator('#settings-sending-messages');
      await section.getByLabel('⌘Return sends, Return adds a line', { exact: true }).check();
      await settled(page, '#settings-sending-messages');
      return { selector: '.window', pad: 0 };
    },
  },
  'ticket-list': {
    alt: 'The list of your support tickets beside the chat, each with where it stands',
    query: 'silent&signedin=1&update=none',
    steps: [
      { text: 'Each ticket says where it stands.', at: '.ticket-list-panel .ticket-row-state.answered' },
      { text: 'Click a ticket to read it and answer.', at: '.ticket-list-panel .ticket-row .ticket-row-name' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      await page.evaluate(async () => (await import('/src/supportTicket.ts')).startTicket((await import('/src/app.ts')).selectedProject(), 'My agents stopped after the update'));
      const panel = page.locator('aside.ticket-panel');
      await panel.getByRole('button', { name: 'Create ticket' }).click();
      await panel.getByRole('button', { name: 'View all your tickets' }).click();
      await page.locator('.ticket-list-panel .ticket-row').nth(3).waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'inbox-recheck': {
    alt: 'The Inbox’s Only you can do list, where Yoke marked an item handled and says why',
    query: 'hands=swept&silent&signedin=1&update=none',
    steps: [
      { text: 'What still needs you says what to do.', at: '[data-hands-id="device"] .hands-todo' },
      { text: 'Yoke took this one off your list, and says why.', at: '[data-hands-id="merged"] .hands-settled' },
      { text: 'Undo puts it back, and Yoke leaves it there.', at: '[data-hands-id="merged"] button:text-is("Undo")' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
      await page.locator('[data-hands-id="merged"] .hands-settled').waitFor();
      await settled(page, '[data-hands-id="merged"]');
      return { selector: '.window', pad: 0 };
    },
  },
  'task-chat': {
    alt: 'A task open on the Board: its conversation fills the panel, with Details and Chat at the top and the message box at the bottom',
    query: 'silent&signedin=1&update=none',
    steps: [
      { text: 'It opens at the newest message, and the conversation fills the panel.', at: '.drawer .task-chat .discussion-line:last-child' },
      { text: 'Press Details for what the task is about, and Chat to come back.', at: '.drawer .task-places [data-place="Details"]' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      const talk = [
        ['Should a newer page beat one that matches better?', 'No. Age only decides between two pages that match equally well.'],
        ['Good. Can we turn it off if people dislike it?', 'Yes. It’s behind the freshness flag, so it goes off without a release.'],
        ['What about pages with no date?', 'They keep the place they have today. About one in twenty has none.'],
        ['Does it slow the search down?', 'No. The same 200 searches take as long as before.'],
        ['Is anything left before Friday?', 'Only the last comparison. I’ll post a picture of it here when it’s done.'],
      ];
      await chatOf(page, [
        ...talk.flatMap(([ask, answer], i) => [
          said(`talk${i}`, 50 - i * 8, `re: srch-42 ${ask}`),
          { type: 'reply', id: `talk${i}`, at: Date.now() - (49 - i * 8) * 60_000, file: `talk${i}.md`, seq: null, is_final: true, text: answer },
        ]),
        { type: 'posted', id: 'after', at: Date.now() - 60_000, file: 'after.md', text: 'The new search order is nearly done.' },
      ], 'after#0');
      await page.evaluate(async () => {
        const [{ setView }, { landOn }] = await Promise.all([import('/src/app.ts'), import('/src/board.ts')]);
        landOn('srch-42', false);
        setView('board');
      });
      await page.locator('.drawer .task-chat .discussion-line').nth(9).waitFor();
      await settled(page, '.drawer .task-compose');
      await page.locator('.drawer .task-places [data-place="Chat"][aria-current="true"]').waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'picture-take-back': {
    alt: 'A picture in a thread, with your thumbs up counted and the feedback buttons under the picture',
    query: 'media&silent&signedin=1&update=none',
    steps: [
      { text: 'A click anywhere on the picture opens it, and does nothing else.', at: '.thread-panel .message-media:has(img[alt="Option A"]) img' },
      { text: 'The buttons are under it now. Press your thumb again to take it back.', at: '.thread-panel .message-media:has(img[alt="Option A"]) .image-tool[aria-label="Thumbs up"]' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      const panel = await openReplies(page, 'Option A');
      const media = panel.locator('.message-media', { has: page.locator('img[alt="Option A"]') }).first();
      await bring(media);
      await media.hover();
      await media.getByRole('button', { name: 'Thumbs up' }).click();
      await media.locator('.image-reactions').waitFor();
      await settled(page, '.thread-panel .message-media:has(img[alt="Option A"])');
      await media.locator('img').hover();
      return { selector: '.window', pad: 0 };
    },
  },
  'thread-new-replies': {
    alt: 'An open thread, scrolled up, with a button at its foot that says 2 new replies came in below',
    query: 'silent&signedin=1&update=none',
    steps: [
      { text: 'Scrolled up, the thread stays where you’re reading.', at: '.thread-panel .thread-list' },
      { text: 'Press this to go to the first new reply.', at: '.thread-panel .thread-new-replies' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      const now = Date.now(), under = { context: `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id: 'a', source: 'reply|a|a-1.md', from: 'Concierge', text: 'What is left' })}\n[End quoted Yoke message]` };
      const left = ['The yearly price needs its own row, so people see what they save.', 'The FAQ link should sit under the prices, not beside them.', 'The button says Start free on two plans and Try it on the third. One name is better.', 'On a phone the plans stack, and the third one starts below the fold.', 'Sam still has to read the last paragraph.', 'The picture at the top is from the old page.', 'The footer link to the terms opens the wrong page.'].join('\n\n');
      await chatOf(page, [
        { type: 'sent', id: 'a', at: now - 9 * 60_000, label: 'Concierge', text: 'What is left on the pricing page?' },
        { type: 'reply', id: 'a', at: now - 8 * 60_000, file: 'a-1.md', seq: null, is_final: true, text: left },
        { type: 'sent', id: 'b', at: now - 7 * 60_000, label: 'Concierge', text: 'And the FAQ?', ...under },
        { type: 'reply', id: 'b', at: now - 6 * 60_000, file: 'b-1.md', seq: null, is_final: true, text: 'Two answers are left to write.\n\nBoth are about moving to the yearly plan.' },
      ], 'a');
      const panel = await openReplies(page, 'pricing page');
      await panel.locator('[data-msg="b#0"]').waitFor();
      await page.waitForTimeout(500);
      await panel.locator('.thread-list').hover();
      await page.mouse.wheel(0, -260);
      await page.waitForTimeout(500);
      for (const [id, text] of [['n1', 'The first FAQ answer is written.'], ['n2', 'And the second. The FAQ is done.']]) {
        await record(page, { type: 'posted', id, at: Date.now(), file: `${id}.md`, text, answers: 'b' });
        await panel.locator(`[data-msg="${id}#0"]`).waitFor({ state: 'attached' });
      }
      await panel.locator('.thread-new-replies', { hasText: '2 new replies' }).waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  groups: {
    alt: 'The Groups list with a group called Engineering, and its name offered after typing @ in the message box',
    query: 'signedin=1&silent=1&update=none&relay=up&members=3&dms',
    steps: [
      { text: 'Groups sit above your channels. Press New group to make one.', at: 'nav.channels .group-list .group-add' },
      { text: 'Type @ and the group’s name to mention everyone in it.', at: '.mentions [role="option"]:has-text("Everyone in Engineering")' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      const nav = page.locator('nav.channels');
      await nav.getByRole('button', { name: 'New group' }).click();
      await nav.getByRole('textbox', { name: 'Group name' }).fill('Engineering');
      for (const who of ['Sam Ortiz', 'Priya Nair']) await nav.locator('.channel-pick', { hasText: who }).locator('input').check();
      await nav.getByRole('button', { name: 'Add', exact: true }).click();
      await nav.locator('.group-list .channel-row.current', { hasText: 'Engineering' }).waitFor();
      await page.locator('.vc-text').click();
      await page.keyboard.type('@eng');
      await page.getByText('Everyone in Engineering').waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'new-chat': {
    alt: 'New chat, with two people in its To field, a name for the conversation and a message written to them',
    query: 'signedin=1&silent=1&update=none&relay=up&members=3&dms',
    steps: [
      { text: 'Type a name and press Return. Add as many people as you like.', at: '.new-chat-page .new-chat-to' },
      { text: 'Name the conversation, or let Yoke name it after them.', at: '.new-chat-page .new-chat-name' },
      { text: 'It says where it goes and who can read it, before you send.', at: '.new-chat-page .new-chat-goes' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'chat');
      await page.getByRole('button', { name: 'New chat' }).click();
      const chat = page.getByRole('region', { name: 'New chat' });
      const to = chat.getByRole('combobox', { name: 'To' });
      for (const who of ['Sam Ortiz', 'Priya Nair']) {
        await to.fill(who);
        await to.press('Enter');
      }
      await chat.getByRole('textbox', { name: 'Name the conversation' }).fill('Pricing launch');
      await chat.getByRole('textbox', { name: 'Message' }).fill('The new pricing page is live. What do you think?');
      return { selector: '.window', pad: 0 };
    },
  },
  'get-support': {
    alt: 'A support ticket about a selected part of Yoke: a thank-you, the ticket’s number and the picture that was sent',
    query: 'silent&signedin=1&update=none',
    steps: [
      { text: 'One press on Get support sent this ticket. Here is its number.', at: 'aside.ticket-panel .ticket-number' },
      { text: 'This is the picture that went with it.', at: 'aside.ticket-panel img.ticket-picture' },
      { text: 'Add anything else here, if you like.', at: 'aside.ticket-panel textarea.ticket-box' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await selectPart(page);
      await page.getByRole('dialog', { name: 'Selection' }).getByRole('button', { name: 'Get support' }).click();
      await page.locator('aside.ticket-panel .ticket-thanks').waitFor();
      await page.locator('aside.ticket-panel img.ticket-picture').waitFor();
      await settled(page, 'aside.ticket-panel .ticket-top');
      return { selector: '.window', pad: 0 };
    },
  },
  'preview-admins': {
    alt: 'A project’s live preview in the Ship tab, with its access set to Admins only',
    query: 'signedin=1&site=live&silent=1&update=none',
    steps: [
      { text: 'Pick Admins only, beside Permissioned and Public.', at: '.deploy-preview select[aria-label="Preview access"]' },
      { text: 'This line says who can open the preview now.', at: '.deploy-preview p:has-text("Admins only:")' },
    ],
    run: async ({ page }) => {
      await view(page, 'deploy');
      const access = page.locator('.deploy-preview select[aria-label="Preview access"]').first();
      await access.waitFor();
      await access.selectOption('admins');
      await page.locator('.deploy-preview p', { hasText: 'Admins only:' }).first().waitFor();
      await settled(page, '.deploy-preview');
      return { selector: '.deploy-preview', pad: 24 };
    },
  },
  'board-add': {
    alt: 'The Board’s filter row, with + Epic and + Task at its end and the form for a new task open',
    query: 'silent&signedin=1&update=none',
    steps: [
      { text: 'Press + Task, or + Epic beside it.', at: '.board-filters .add-item[aria-label="New task"]' },
      { text: 'Type its name and press Return. It’s on the Board, and opens.', at: '.board-filters .new-item-title' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'board');
      await page.locator('.board-view .card').first().waitFor();
      await page.locator('.board-filters .add-item[aria-label="New task"]').click();
      await page.locator('.board-filters .new-item-title').fill('Add a search box to the help page');
      await page.locator('.board-filters .new-item-add:not([disabled])').waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'codex-limits': {
    alt: 'Settings → Accounts, where the Agents list shows how much of its limit a Codex agent on another Mac has used',
    query: 'accounts&codexused=12&remotecooks&silent=1&update=none',
    steps: [
      { text: 'A Codex agent on another of your Macs, with how much of its limit is used and when it resets.', at: '.agent-limits .agent-limits-row:has-text("58% used")' },
      { text: 'A Claude agent there shows its limits as of its last reply.', at: '.agent-limits .agent-limits-row:has-text("As of its last reply")' },
    ],
    run: async ({ page }) => {
      await settings(page, 'Accounts');
      await page.locator('.agent-limits').getByText('58% used').waitFor();
      await settled(page, '.agent-limits');
      return { selector: '.agent-limits', pad: 24 };
    },
  },
  'answer-link': {
    alt: 'A chat where an agent was asked for a secret link to its report, and answers with the link',
    query: 'signedin=1&silent=1&update=none',
    steps: [
      { text: 'Ask in your own words for a link to an agent’s answer.', at: '.thread-panel .bubble:has-text("Send me a secret link")' },
      { text: 'The agent makes the link and gives it to you here.', at: '.thread-panel a[data-href*="/s/"]' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      const now = Date.now(), under = { context: `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id: 'report', source: 'reply|report|report.md', from: 'AD', text: '84 people came' })}\n[End quoted Yoke message]` };
      const answer = (id, minutes, text) => ({ type: 'reply', id, at: now - minutes * 60_000, file: `${id}.md`, seq: null, is_final: true, text });
      await chatOf(page, [
        said('report', 9, 'How did the open day go?'),
        answer('report', 7, '**84 people came**, about twice as many as last year.\n\n- The seed table ran out by noon.\n- 31 people joined the mailing list.\n- Most asked for a second day in autumn.'),
        { ...said('ask', 3, 'Send me a secret link to your report'), ...under },
        answer('ask', 2, 'Here it is. Only this project’s members can open it.\n\nhttps://yoke.is/s/garden/open-day#k=made-up'),
      ], 'report');
      const panel = await openReplies(page, 'open day go');
      await panel.locator('a[data-href*="/s/"]').waitFor();
      await settled(page, '.thread-panel a[data-href*="/s/"]');
      return { selector: '.window', pad: 0 };
    },
  },
  'catch-up': {
    alt: 'Catch up, with a question that waits for you, a message nobody has answered yet, and what was decided',
    query: 'calm&silent&signedin=1&update=none',
    steps: [
      { text: 'What waits on you comes first.', at: 'main.catch-up section[aria-label="Your turn"] h2' },
      { text: 'Click a row to open that exact message.', at: 'main.catch-up section[aria-label="Your turn"] .catch-up-item' },
      { text: 'Below: what you wait for, and what was decided.', at: 'main.catch-up section[aria-label="Waiting on others"] h2' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      const now = Date.now();
      const answer = (id, minutes, text) => ({ type: 'reply', id, at: now - minutes * 60_000, file: `${id}.md`, seq: null, is_final: true, text });
      await chatOf(page, [
        said('report', 95, 'How did the open day go?'),
        answer('report', 90, '84 people came, about twice as many as last year.'),
        said('beds', 60, 'Which beds do we plant first?'),
        answer('beds', 55, 'The south beds: they get the most sun.'),
        said('letter', 40, 'Draft the thank-you letter to the volunteers'),
        said('seeds', 30, 'Are we short of any seeds?'),
        answer('seeds', 25, '<!-- yoke:needs-answer -->\nYes, beans and squash. Shall I order more today?'),
      ], 'seeds');
      await page.locator('nav.side').getByRole('button', { name: 'Catch up', exact: true }).click();
      await page.locator('main.catch-up section[aria-label="Your turn"] .catch-up-item:has-text("Shall I order")').waitFor();
      await page.locator('main.catch-up .catch-up-item:has-text("most sun")').waitFor();
      await settled(page, 'main.catch-up section');
      return { selector: '.window', pad: 0 };
    },
  },
  'mention-viewers': {
    alt: 'An invited person types @V in a shared project, and the list offers Vera Cruz, a Viewer',
    query: 'mode=guest&calm&silent&signedin=1&update=none',
    steps: [
      { text: 'In a project someone shared with you, type @ and part of a name.', at: '.vc-box .vc-text' },
      { text: 'Viewers are in the @ list too.', at: '.mentions li.mention-row:has-text("Vera Cruz")' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      const text = page.locator('.vc-box .vc-text');
      await text.waitFor();
      await text.click();
      await text.pressSequentially('@V');
      await page.locator('.mentions li.mention-row:has-text("Vera Cruz")').waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'other-mac-login': {
    alt: 'Settings, Accounts, signing in to another Claude login on another Mac: its link, and a box for the code',
    query: 'accounts&othermacs=picture&signedin=1&update=none',
    steps: [
      { text: 'Your other Macs, and how many Claude logins each has.', at: '.mac-logins .account-head' },
      { text: 'Sign in in your browser, then paste the code here.', at: '.mac-logins input[name="signin-code"]' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await settings(page, 'Accounts on your other Macs');
      const box = page.locator('.mac-logins');
      await box.locator('.mac-sign-in').first().click();
      await box.locator('input[name="signin-code"]').waitFor();
      await settled(page, '.mac-logins input[name="signin-code"]');
      await box.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
      return { selector: '.mac-logins' };
    },
  },
  'thread-names': {
    alt: 'A reply thread headed with its own name, Open day plans, and a pencil to change it',
    query: 'signedin=1&silent=1&update=none',
    steps: [
      { text: 'What this thread is about, named by the agent that answered.', at: '.thread-panel .thread-name h3' },
      { text: 'In your own project, point at the name and press its pencil to change it.', at: '.thread-panel .thread-rename' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      const now = Date.now();
      const answer = (id, minutes, text) => ({ type: 'reply', id, at: now - minutes * 60_000, file: `${id}.md`, seq: null, is_final: true, text });
      await chatOf(page, [
        said('beds', 40, 'Which beds do we plant first?'),
        answer('beds', 37, 'The south beds. They get the most sun in March.\n\n<!-- yoke:thread-name Spring planting order -->'),
        said('plans', 9, 'What do we still need for the open day on Saturday?'),
        answer('plans', 7, 'Three things:\n\n- Someone to run the seed table.\n- Signs for the car park.\n- Tea for about 80 people.\n\n<!-- yoke:thread-name Open day plans -->'),
      ], 'plans');
      const panel = await openReplies(page, 'open day on Saturday');
      // Its pencil shows only while the name is pointed at.
      await panel.locator('.thread-name h3', { hasText: 'Open day plans' }).hover();
      await settled(page, '.thread-panel .thread-name h3');
      return { selector: '.window', pad: 0 };
    },
  },
  'one-key-shortcuts': {
    alt: 'The list of keyboard shortcuts, with F for Find, C for Chat and B for Board, and a checkbox for one-key shortcuts',
    query: 'signedin=1&silent=1&update=none',
    steps: [
      { text: 'Press F to find, from anywhere you aren’t typing.', at: '[role="dialog"][aria-label="Keyboard shortcuts"] dt:has-text("Find")' },
      { text: 'Turn the single keys off here.', at: '[role="dialog"][aria-label="Keyboard shortcuts"] label:has(input[name="one-key"])' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await page.keyboard.press('Meta+/');
      await page.locator('[role="dialog"][aria-label="Keyboard shortcuts"] input[name="one-key"]').waitFor();
      await settled(page, '[role="dialog"][aria-label="Keyboard shortcuts"]');
      return { selector: '.window', pad: 0 };
    },
  },
  'first-examples': {
    alt: 'A new project’s chat, which says what the Concierge does and lists four examples to press',
    query: 'signedin=1&silent=1&update=none',
    steps: [
      { text: 'Press an example to put it in the message box.', at: '.chat-guide li button' },
      { text: 'Change it if you like, then send it.', at: '.composer-wrap .vc-text' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await chatOf(page, []);
      await page.locator('.chat-guide li button').nth(1).click();
      await settled(page, '.chat-guide li button');
      return { selector: '.window', pad: 0 };
    },
  },
  'instant-replies': {
    alt: 'A chat where one question already has its reply in its thread, and the next one says which agent has it',
    query: 'frontline&researchers&calm&silent=1&signedin=1&update=none',
    steps: [
      { text: 'A question Yoke can answer gets its reply at once, in its thread.', at: '.thread .thread-bar' },
      { text: 'For real work, it says who has it.', at: '.thread .working.handoff' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      // Each question is five seconds into a minute, so it and its answer show the same time.
      const now = Date.now(), minute = now - (now % 60_000) + 5_000;
      const asked = (ago) => minute - ago * 60_000;
      const ask = (id, ago, text) => said(id, (now - asked(ago)) / 60_000, text);
      const answer = (id, ago, text, is_final) => ({ type: 'reply', id, at: asked(ago) + 2_000, file: `front-${id}.md`, seq: null, is_final, text });
      await chatOf(page, [
        ask('instant-hours', 2, 'When does the open day start?'),
        answer('instant-hours', 2, 'At 10 on Saturday. The gates open at 9:30 for volunteers.', true),
        ask('instant-slow', 1, 'The sign-up page feels slow. Can someone find out why?'),
        answer('instant-slow', 1, 'I’m passing this to a researcher now.', false),
      ], 'instant-slow');
      await page.evaluate(async (since) => {
        const { state } = await import('/src/app.ts');
        window.__frontLine.stands(state.selected, 'instant-slow', { stage: 'picked_up', to: 'researcher-1', at: since, since });
      }, asked(1) + 4_000);
      await page.locator('.thread .working.handoff').filter({ hasText: 'picked up' }).waitFor();
      await page.locator('.thread .thread-bar').nth(1).waitFor();
      await settled(page, '.thread .working.handoff');
      return { selector: '.window', pad: 0 };
    },
  },
  'search-chats': {
    alt: 'Search chats open over the chat, listing the messages that match',
    query: 'calm&silent=1&signedin=1&update=none',
    steps: [
      { text: 'Type a few words you remember.', at: '.command-palette input, [role="combobox"][aria-label="Search chats"]' },
      { text: 'Press a message to open it in its thread.', at: '.command-results [aria-label="Messages"] .command-option' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      const answer = (id, minutes, text) => ({ type: 'reply', id, at: Date.now() - minutes * 60_000, file: `${id}.md`, seq: null, is_final: true, text });
      await chatOf(page, [
        said('find-beds', 95, 'Which beds do we plant first for the open day?', PRIYA),
        answer('find-beds', 90, 'The south beds: they get the most sun.'),
        said('find-people', 60, 'How many people came to the open day last year?'),
        answer('find-people', 55, 'About 40. This open day has 84 signed up.'),
        said('find-letter', 30, 'Draft the thank-you letter to the volunteers', SAM),
      ], 'find-letter');
      await page.getByRole('button', { name: 'Search chats', exact: true }).click();
      await page.getByRole('combobox', { name: 'Search chats', exact: true }).fill('open day');
      await page.locator('.command-results [aria-label="Messages"] .command-option').first().waitFor();
      await settled(page, '.command-results [aria-label="Messages"] .command-option');
      return { selector: '.window', pad: 0 };
    },
  },
  'move-message': {
    alt: 'A message’s menu with Move to channel open, listing the channels it can go to',
    query: 'silent&signedin=1&update=none&demochannels&joinchannel&calm',
    steps: [
      { text: 'Open More on a message, then Move to channel.', at: '.thread [data-msg="move-price"] .msg-menu > summary' },
      { text: 'Pick the channel. The replies go along.', at: '[role="group"][aria-label="Move to channel"] [role="menuitem"]' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await chatOf(page, [
        said('move-price', 12, 'Should the launch page show prices?'),
        { type: 'reply', id: 'move-price', at: Date.now() - 11 * 60_000, file: 'move-price.md', seq: null, is_final: true, text: 'Yes. Show both plans, with the yearly one first.' },
      ], 'move-price');
      await page.locator('.thread [data-msg="move-price"] .msg-menu > summary').first().press('Enter');
      await page.locator('.msg-menu[open] .move-message').press('Enter');
      await page.getByRole('group', { name: 'Move to channel' }).getByRole('menuitem').first().waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'merge-queue': {
    alt: 'The Ship tab’s merge queue, with Jump queue on the pull requests that wait',
    query: 'queue=1&signedin=1&silent=1&update=none&calm',
    steps: [
      { text: 'What is being checked now, and what waits behind it.', at: '[data-queued="127"]' },
      { text: 'Move one to the front. You have 10 seconds to undo.', at: '[data-queued="129"] button' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await view(page, 'deploy');
      const panel = page.getByRole('region', { name: 'Merge queue' });
      await panel.locator('li[data-queued="129"] button').waitFor();
      await settled(page, '[data-queued="129"]');
      return { selector: '.window', pad: 0 };
    },
  },
  'answer-live': {
    alt: 'An agent’s live view with its question under the screen and a button for each answer',
    query: 'prompt&calm&signedin=1&silent=1&update=none',
    steps: [
      { text: 'The agent’s screen, as it is now.', at: '.live-view .screen' },
      { text: 'Press an answer here. Yoke presses it for the agent.', at: '.live-view .live-prompts .options button' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      // The question comes with a status poll, which a loaded machine can stretch past the usual wait.
      await page.locator('.agent-prompt').first().waitFor({ timeout: 45_000 });
      await page.evaluate(async () => {
        const [{ openLive }, { state }] = await Promise.all([import('/src/components/liveView.ts'), import('/src/app.ts')]);
        openLive(state.projects.find((p) => p.id === state.selected), 'sous');
      });
      await page.locator('.live-view .live-prompts .options button').nth(2).waitFor();
      await settled(page, '.live-view .live-prompts');
      return { selector: '.window', pad: 0 };
    },
  },
  'joined-inbox': {
    alt: 'The Inbox with a mention and a reply from a project someone else shared with you',
    query: 'joined&project=Launch&signedin=1&relay=up&silent=1&calm=1&update=none',
    steps: [
      { text: 'Someone mentioned you in a project you joined.', at: 'section[aria-label="Mentions"] .inbox-item' },
      { text: 'Someone answered you there.', at: 'section[aria-label="New in your threads"] .inbox-item' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await page.evaluate(async () => {
        const [{ state, render }, { chat, loadThreads }, { saveCursors }] = await Promise.all(['/src/app.ts', '/src/chat.ts', '/src/inboxRead.ts'].map((m) => import(m)));
        const room = 'a'.repeat(32), at = Date.now() - 20 * 60_000;
        const quote = `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id: '01SAMASKS', source: 'message|01SAMASKS', from: 'Sam', text: 'Should the launch page show prices?' })}\n[End quoted Yoke message]`;
        const sent = (id, minutes, text, more) => ({ type: 'sent', id, at: at + minutes * 60_000, text, to: room, label: 'AD', ...more });
        localStorage.setItem(`yoke-mock-thread-${room}`, JSON.stringify([
          sent('01SAMASKS', 0, 'Should the launch page show prices?', { author: { id: 'user_sam', name: 'Sam', role: 'guest' } }),
          sent('01HOSTREPLY', 5, 'Yes, show both plans.', { context: quote }),
          sent('01HOSTASKS', 10, '@Sam can you write the headline?'),
        ]));
        saveCursors({ id: 'user_sam', name: 'Sam', role: 'guest' }, { [room]: { k: 'sent|01SAMASKS', n: 0 } });
        chat.threads.delete(room);
        new MutationObserver(() => { window.__noticed ||= !!document.querySelector('.toast')?.textContent.includes('mentioned you'); }).observe(document.body, { childList: true });
        await loadThreads(state.projects);
        render();
      });
      await page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
      await page.locator('section[aria-label="Mentions"] .inbox-item').filter({ hasText: 'write the headline' }).waitFor();
      await page.locator('section[aria-label="New in your threads"] .inbox-item').filter({ hasText: 'show both plans' }).waitFor();
      // The mention's own notice covers the search box for a few seconds.
      await page.waitForFunction(() => window.__noticed && !document.querySelector('.toast'), null, { timeout: 30_000 });
      await settled(page, 'section[aria-label="Mentions"] .inbox-item');
      return { selector: '.window', pad: 0 };
    },
  },
  'approve-inbox': {
    alt: 'Only you can do in the Inbox, with what blocks a task, the proposed fix and an Approve button',
    query: 'hands=tasks&signedin=1&silent=1&update=none&calm',
    steps: [
      { text: 'What is in the way, and the fix your agent proposes.', at: '[data-hands-id="address"] .hands-ask' },
      { text: 'Approve it here. Undo is beside it after.', at: '[data-hands-id="address"] .hands-ask-actions .approve' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
      await page.locator('[data-hands-id="address"] .hands-ask-actions .approve').waitFor();
      await settled(page, '[data-hands-id="address"]');
      return { selector: '.window', pad: 0 };
    },
  },
  'card-files-invited': {
    alt: 'A task’s card in a project you were invited to, with a file you added',
    query: 'mode=guest&access=collaborator&update=none&silent=1&calm',
    steps: [
      { text: 'Add files, or drop them here.', at: '.drawer .card-files .card-files-add' },
      { text: 'The file shows on the card for everyone.', at: '.drawer .card-files .lib-tile' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await page.locator('.view-toggle button[aria-label^="Build"]').click();
      await page.locator('.card:not(.epic-card)').first().click();
      const files = page.locator('.drawer .card-files');
      await files.waitFor();
      const picture = await page.locator('.board-view').screenshot();
      await files.locator('input.card-files-input').setInputFiles({ name: 'new-layout.png', mimeType: 'image/png', buffer: picture });
      await files.locator('.lib-tile', { hasText: 'new-layout.png' }).waitFor();
      await settled(page, '.drawer .card-files .lib-tile');
      await files.evaluate((el) => el.scrollIntoView({ block: 'center' }));
      return { selector: '.window', pad: 0 };
    },
  },
  'page-link-people': {
    alt: 'A private page in In Use with one link that three people are in by, and places left',
    query: 'links=shared&signedin=1&silent=1&update=none&calm',
    steps: [
      { text: 'One link, and how many places it has left.', at: '.shipped-people .shipped-shared > span' },
      { text: 'Who is in by it. Remove one person, or stop new people.', at: '.shipped-people .shipped-shared li' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      // The mock's second person tests a name with markup in it, and its third has none.
      await page.evaluate(() => {
        const ipc = window.__TAURI_INTERNALS__, mock = ipc.invoke.bind(ipc), names = ['Ada Park', 'Sam Ortiz', 'Priya Nair'];
        const named = (v) => {
          if (!v || typeof v !== 'object') return v;
          if (Array.isArray(v)) return v.map(named);
          return Object.fromEntries(Object.entries(v).map(([k, it]) => [k, k === 'people' && Array.isArray(it) ? it.map((p, i) => ({ ...p, name: names[i] })) : named(it)]));
        };
        ipc.invoke = async (cmd, ...rest) => {
          const got = await mock(cmd, ...rest);
          return /link/.test(cmd) ? named(got) : got;
        };
      });
      await view(page, 'shipped');
      await page.locator('.shipped-open').first().click();
      await page.locator('.shipped-people .shipped-shared li', { hasText: 'Priya Nair' }).first().waitFor();
      await settled(page, '.shipped-people');
      await page.locator('.shipped-people').evaluate((el) => el.scrollIntoView({ block: 'center' }));
      return { selector: '.window', pad: 0 };
    },
  },
  'mac-gets-app': {
    alt: 'Adding a Mac, with the Yoke app in the list of what setup installed there',
    query: 'signedin=1&silent=1&update=none&calm',
    steps: [
      { text: 'The tools your agents need, as before.', at: '#mac-setup .worker-tools li' },
      { text: 'Setup puts the latest Yoke app on that Mac too.', at: '#mac-setup .worker-tools li:has-text("Yoke app")' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await settings(page, 'Macs');
      const macs = page.locator('section.macs-section');
      await macs.getByRole('button', { name: 'Add a Mac' }).click();
      const setup = macs.locator('#mac-setup');
      await setup.waitFor();
      const typeIt = setup.getByRole('button', { name: 'Type its address instead' });
      if (await typeIt.isVisible()) await typeIt.click();
      const inputs = setup.locator('input[type="text"]:visible, input:not([type]):visible');
      for (const [i, v] of ['sunroom-imac.local', '/Users/dana/project', 'Sunroom iMac'].entries()) if (!(await inputs.nth(i).inputValue())) await inputs.nth(i).fill(v);
      await setup.getByRole('button', { name: 'Check this Mac' }).click();
      await setup.getByRole('button', { name: 'Set up this Mac' }).click();
      await setup.locator('.worker-tools li', { hasText: 'Yoke app' }).locator('.worker-ready').waitFor();
      await settled(page, '#mac-setup .worker-tools');
      await setup.locator('.worker-tools').evaluate((el) => el.scrollIntoView({ block: 'center' }));
      // Settings' own list, left of this, names tools a release picture can't show.
      return { selector: '#mac-setup .worker-tools', pad: 24 };
    },
  },
  'thread-link-follows': {
    alt: 'The Secret link dialog of a reply thread, saying later messages are added while Yoke is open',
    query: 'signedin=1&silent=1&update=none&relay=up&calm',
    steps: [
      { text: 'Press Secret link at the top of a thread. One link shares all of it.', at: 'dialog[open].secret-share-dialog .secret-share-section .secret-share-field-row' },
      { text: 'Replies written later are added to the same link.', at: 'dialog[open].secret-share-dialog p:has-text("later messages are added")' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      const now = Date.now();
      const answer = (id, minutes, text) => ({ type: 'reply', id, at: now - minutes * 60_000, file: `${id}.md`, seq: null, is_final: true, text });
      // The mock's links follow a thread whose id starts with thread-.
      await chatOf(page, [
        said('thread-openday', 9, 'What do we still need for the open day on Saturday?'),
        answer('thread-openday', 7, 'Three things:\n\n- Someone to run the seed table.\n- Signs for the car park.\n- Tea for about 80 people.\n\n<!-- yoke:thread-name Open day plans -->'),
      ], 'thread-openday');
      const panel = await openReplies(page, 'open day on Saturday');
      await panel.locator('.side-panel-head').getByRole('button', { name: 'Secret link', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Share a secret link' });
      await dialog.getByText('later messages are added while Yoke is open', { exact: false }).waitFor();
      return { selector: '.window', pad: 0 };
    },
  },
  'agent-gives-up': {
    alt: 'A blocked task where an agent says it gave up after 3 tries, and why',
    query: 'signedin=1&silent=1&update=none',
    steps: [
      { text: 'The task is held in Blocked, and no agent has it.', at: '.drawer .task-status select' },
      { text: 'How many tries it took, and why it stopped.', at: '.drawer :text("Gave up after 3 tries")' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      const said = 'Unblock: Gave up after 3 tries. The news sites answer "too many requests" above 4 pages a second, and each fix only moved the limit to another site. It needs a crawl rate for each site, not one for all.';
      await page.evaluate(async (said) => {
        // The mock signs what its page writes as the person; an agent's own command writes this.
        const ipc = window.__TAURI_INTERNALS__, mock = ipc.invoke.bind(ipc);
        const signed = (v) => {
          if (!v || typeof v !== 'object') return v;
          if (Array.isArray(v)) return v.map(signed);
          return v.text === said ? { ...v, author: 'crawler' } : Object.fromEntries(Object.entries(v).map(([k, it]) => [k, signed(it)]));
        };
        ipc.invoke = async (...args) => signed(await mock(...args));
        const { HOOLI_BEADS } = await import('/dev/memoryFixture.ts');
        HOOLI_BEADS.find((b) => b.id === 'srch-44').assignee = null;
        const app = await import('/src/app.ts');
        await app.call('bead_write', { id: app.state.selected, bead: 'srch-44', write: { kind: 'comment', text: said } });
      }, said);
      await view(page, 'board');
      // Opening a task does nothing until the Board is there.
      await page.locator('main.board .card').first().waitFor();
      await page.evaluate(async () => (await import('/src/board.ts')).openBead('srch-44'));
      await page.locator('.drawer', { hasText: 'Gave up after 3 tries' }).waitFor();
      await settled(page, '.drawer .task-status select');
      await page.locator('.drawer :text("Gave up after 3 tries")').first().evaluate((el) => el.scrollIntoView({ block: 'nearest' }));
      return { selector: '.window', pad: 0 };
    },
  },
  'own-agent-sign-in': {
    alt: 'Add agents in a shared project, with the sign-in to Claude open in the form for your own agent',
    query: 'mode=guest&access=owner&relay=up&silent=1&update=none&calm&nologin=1',
    steps: [
      { text: 'Pick Claude or Codex for your own agent.', at: 'form[aria-label="Your own agent"] [aria-label="Kind of your agent"] button' },
      { text: 'Not signed in on this Mac? Sign in right here.', at: 'form[aria-label="Your own agent"] .signin button:has-text("Open in browser")' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await page.locator('.panel-add-agent').first().click();
      const mine = page.locator('form[aria-label="Your own agent"]');
      await mine.getByText("You aren't signed in to Claude on this Mac.").waitFor();
      await mine.getByRole('list', { name: 'Kind of your agent' }).getByRole('button', { name: 'Claude' }).click();
      await mine.getByRole('button', { name: 'Open in browser' }).waitFor();
      await settled(page, 'form[aria-label="Your own agent"] .signin');
      await mine.locator('.signin').evaluate((el) => el.scrollIntoView({ block: 'end' }));
      return { selector: '.window', pad: 0 };
    },
  },
  'first-log-in': {
    alt: 'Yoke’s first screen, with Log in beside Start a project',
    query: 'mode=fresh&relay=up&update=none',
    steps: [
      { text: 'Have an account? Log in opens your browser.', at: 'main button:text-is("Log in")' },
      { text: 'Were you invited? Paste the link here and press Join.', at: 'main textarea[name=link]' },
    ],
    run: async ({ page }) => {
      await page.setViewportSize({ width: 1200, height: 675 });
      await page.locator('main textarea[name=link]').waitFor();
      // Every scene starts signed in.
      await page.evaluate(async () => (await import('/src/signin.ts')).signOut());
      await page.getByRole('main').getByRole('button', { name: 'Log in', exact: true }).waitFor();
      await settled(page, 'main.first-run');
      return { selector: 'main.first-run', pad: 0 };
    },
  },
};
